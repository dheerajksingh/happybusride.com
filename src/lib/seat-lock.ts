import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";
import { occupantInterval, segmentsOverlap, bookingInterval, type StopLite } from "@/lib/segment";
import type Redis from "ioredis";

const LOCK_DURATION_MINUTES = 5;
const LOCK_TTL_SECONDS = LOCK_DURATION_MINUTES * 60;

// Abandoned-checkout grace period. A PENDING booking that hasn't been paid
// within this window is auto-cancelled so its seat returns to inventory —
// otherwise an unfinished checkout would hold the segment forever.
const PENDING_TTL_MINUTES = 15;

/**
 * Auto-cancel stale PENDING bookings on a trip (no successful payment, older
 * than the grace period) so their seats are freed. Idempotent; called lazily
 * from inventory reads/locks. PENDING implies payment hasn't completed
 * (payment success flips the booking to CONFIRMED), but we still guard against
 * a paid-but-not-yet-confirmed booking via the payment-status check.
 */
export async function expireStalePendingBookings(tripId: string): Promise<void> {
  const cutoff = new Date(Date.now() - PENDING_TTL_MINUTES * 60 * 1000);
  await prisma.booking.updateMany({
    where: {
      tripId,
      status: "PENDING",
      createdAt: { lt: cutoff },
      NOT: { payment: { status: "SUCCESS" } },
    },
    data: { status: "CANCELLED_USER", cancellationReason: "Payment not completed in time" },
  });
}

type SeatSegment = { boardingStopId?: string | null; droppingStopId?: string | null };
type Interval = { board: number; drop: number };

async function tripStops(tripId: string): Promise<StopLite[]> {
  const trip = await prisma.trip.findUnique({
    where: { id: tripId },
    select: { schedule: { select: { route: { select: { stops: {
      select: { id: true, cityId: true, stopOrder: true, distanceFromOriginKm: true },
      orderBy: { stopOrder: "asc" },
    } } } } } },
  });
  return trip?.schedule.route.stops ?? [];
}

/** Any active (non-cancelled, non-refunded) booking on these seats whose segment overlaps `req`? */
async function findBookingConflict(
  tripId: string,
  seatIds: string[],
  stops: StopLite[],
  req: Interval,
): Promise<boolean> {
  const seats = await prisma.bookingsSeat.findMany({
    where: { tripId, seatId: { in: seatIds }, booking: { status: { notIn: ["CANCELLED_USER", "CANCELLED_OPERATOR", "REFUNDED"] } } },
    select: {
      seatId: true,
      booking: { select: { boardingStopId: true, droppingStopId: true, boardingStopOrder: true, droppingStopOrder: true } },
    },
  });
  return seats.some((s) => {
    const iv = bookingInterval(stops, s.booking);
    return segmentsOverlap(req.board, req.drop, iv.board, iv.drop);
  });
}

function lockKey(tripId: string, seatId: string): string {
  return `seatlock:${tripId}:${seatId}`;
}

type RedisLockValue = {
  board: number;
  drop: number;
  expiresAtMs: number;
  boardingStopId: string | null;
  droppingStopId: string | null;
};

function isLive(v: RedisLockValue | null | undefined, now: number): v is RedisLockValue {
  return !!v && typeof v.expiresAtMs === "number" && v.expiresAtMs > now;
}

/** Parse a hash-field value written by `LOCK_SCRIPT`. Null on missing/corrupt data. */
function parseLockValue(raw: string | null | undefined): RedisLockValue | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as RedisLockValue;
  } catch {
    return null;
  }
}

/** Unwrap an ioredis pipeline result (`[Error | null, reply][]`) into plain replies, throwing on any command error. */
function unwrapPipeline<T>(results: [Error | null, unknown][] | null): T[] {
  if (!results) return [];
  return results.map(([err, reply]) => {
    if (err) throw err;
    return reply as T;
  });
}

/**
 * Atomically, across every requested seat key: reject if another user holds an
 * unexpired lock on an overlapping segment on ANY of them, else record this
 * user's lock on ALL of them. One Lua script keeps the multi-seat check-and-set
 * atomic without a Postgres Serializable transaction (and the false
 * "unavailable" errors a serialization-conflict retry can surface under
 * contention, e.g. several OTAs polling the same popular trip at once).
 */
const LOCK_SCRIPT = `
local userId = ARGV[1]
local reqBoard = tonumber(ARGV[2])
local reqDrop = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
local ttl = ARGV[5]
local value = ARGV[6]

for i = 1, #KEYS do
  local entries = redis.call('HGETALL', KEYS[i])
  for j = 1, #entries, 2 do
    local field = entries[j]
    local raw = entries[j + 1]
    if field ~= userId then
      local ok, decoded = pcall(cjson.decode, raw)
      if ok and decoded.expiresAtMs and tonumber(decoded.expiresAtMs) > now then
        if reqBoard < tonumber(decoded.drop) and tonumber(decoded.board) < reqDrop then
          return 0
        end
      else
        redis.call('HDEL', KEYS[i], field)
      end
    end
  end
end

for i = 1, #KEYS do
  redis.call('HSET', KEYS[i], userId, value)
  redis.call('EXPIRE', KEYS[i], ttl)
end

return 1
`;

async function lockSeatsRedis(
  redis: Redis,
  tripId: string,
  seatIds: string[],
  userId: string,
  segment: SeatSegment,
  req: Interval,
): Promise<{ success: boolean; message?: string; expiresAt?: Date }> {
  const now = Date.now();
  const expiresAtMs = now + LOCK_TTL_SECONDS * 1000;
  const value: RedisLockValue = {
    board: req.board,
    drop: req.drop,
    expiresAtMs,
    boardingStopId: segment.boardingStopId ?? null,
    droppingStopId: segment.droppingStopId ?? null,
  };
  const keys = seatIds.map((seatId) => lockKey(tripId, seatId));

  const ok = await redis.eval(
    LOCK_SCRIPT,
    keys.length,
    ...keys,
    userId,
    String(req.board),
    String(req.drop),
    String(now),
    String(LOCK_TTL_SECONDS),
    JSON.stringify(value),
  );

  if (Number(ok) !== 1) {
    return { success: false, message: "One or more seats are no longer available." };
  }
  return { success: true, expiresAt: new Date(expiresAtMs) };
}

async function lockSeatsPostgres(
  tripId: string,
  seatIds: string[],
  userId: string,
  segment: SeatSegment,
  stops: StopLite[],
  req: Interval,
): Promise<{ success: boolean; message?: string; expiresAt?: Date }> {
  const expiresAt = new Date(Date.now() + LOCK_TTL_SECONDS * 1000);

  const run = () =>
    prisma.$transaction(async (tx) => {
      const now = new Date();

      // Drop globally-expired locks and this user's prior locks on these seats
      // (so re-locking / changing segment is idempotent).
      await tx.seatLock.deleteMany({ where: { expiresAt: { lt: now } } });
      await tx.seatLock.deleteMany({ where: { tripId, seatId: { in: seatIds }, userId } });

      const otherLocks = await tx.seatLock.findMany({
        where: { tripId, seatId: { in: seatIds }, expiresAt: { gte: now }, userId: { not: userId } },
        select: { seatId: true, boardingStopId: true, droppingStopId: true },
      });
      for (const l of otherLocks) {
        const iv = occupantInterval(stops, l.boardingStopId, l.droppingStopId);
        if (segmentsOverlap(req.board, req.drop, iv.board, iv.drop)) {
          return { success: false as const, message: "One or more seats are no longer available." };
        }
      }

      const seats = await tx.bookingsSeat.findMany({
        where: { tripId, seatId: { in: seatIds }, booking: { status: { notIn: ["CANCELLED_USER", "CANCELLED_OPERATOR", "REFUNDED"] } } },
        select: {
          seatId: true,
          booking: { select: { boardingStopId: true, droppingStopId: true, boardingStopOrder: true, droppingStopOrder: true } },
        },
      });
      for (const s of seats) {
        const iv = bookingInterval(stops, s.booking);
        if (segmentsOverlap(req.board, req.drop, iv.board, iv.drop)) {
          return { success: false as const, message: "One or more seats are already booked." };
        }
      }

      await tx.seatLock.createMany({
        data: seatIds.map((seatId) => ({
          tripId, seatId, userId, expiresAt,
          boardingStopId: segment.boardingStopId ?? null,
          droppingStopId: segment.droppingStopId ?? null,
        })),
      });

      return { success: true as const, expiresAt };
    }, { isolationLevel: "Serializable" });

  try {
    return await run();
  } catch (err: any) {
    // Retry once on serialization failure
    if (err?.code === "P2034") {
      try { return await run(); } catch { /* fall through */ }
    }
    return { success: false, message: "One or more seats are no longer available." };
  }
}

/**
 * Lock seats for a user for a specific segment. A seat can be locked only if no
 * unexpired lock by another user, and no active (non-cancelled) booking, covers
 * an OVERLAPPING segment.
 *
 * Confirmed bookings remain the Postgres source of truth and are always
 * checked there first. The hold itself lives in Redis when configured (a TTL
 * key per seat, checked and set atomically via Lua — see `lockSeatsRedis`),
 * falling back to the original Postgres Serializable-transaction lock when
 * Redis isn't configured (e.g. local dev without REDIS_URL set).
 *
 * This lock is a soft, advisory hold for UX ("don't let two people both think
 * they're buying this seat while browsing") — the actual overselling guard is
 * the Serializable re-check against `BookingsSeat` in `/api/payments/initiate`
 * at booking-creation time, which doesn't trust that this lock was acquired
 * for the segment now being booked.
 */
export async function lockSeats(
  tripId: string,
  seatIds: string[],
  userId: string,
  segment: SeatSegment = {},
): Promise<{ success: boolean; message?: string; expiresAt?: Date }> {
  const stops = await tripStops(tripId);
  const req = occupantInterval(stops, segment.boardingStopId ?? null, segment.droppingStopId ?? null);

  // Reject a degenerate/inverted segment outright — same guard as
  // `/api/payments/initiate`. An empty or backwards interval would otherwise
  // overlap nothing and silently "lock" a seat without blocking anyone.
  // Unreachable through the passenger UI (it only ever echoes back stop ids
  // this same code already resolved), but `lockSeats` has no way to know a
  // given caller is trustworthy — any other caller sending raw stop ids
  // (a hand-crafted request, a future partner API) must be checked here too.
  if (req.board >= req.drop) {
    return { success: false, message: "Invalid boarding/dropping stops." };
  }

  // Free up seats held by abandoned checkouts before checking conflicts.
  await expireStalePendingBookings(tripId);

  if (await findBookingConflict(tripId, seatIds, stops, req)) {
    return { success: false, message: "One or more seats are already booked." };
  }

  const redis = getRedis();
  if (redis) {
    return lockSeatsRedis(redis, tripId, seatIds, userId, segment, req);
  }
  return lockSeatsPostgres(tripId, seatIds, userId, segment, stops, req);
}

export async function releaseSeats(tripId: string, seatIds: string[], userId: string): Promise<void> {
  if (!seatIds.length) return;
  const redis = getRedis();
  if (redis) {
    const pipeline = redis.pipeline();
    for (const seatId of seatIds) pipeline.hdel(lockKey(tripId, seatId), userId);
    await pipeline.exec();
    return;
  }
  await prisma.seatLock.deleteMany({ where: { tripId, seatId: { in: seatIds }, userId } });
}

/**
 * Does `userId` currently hold a live lock on every seat in `seatIds`? Used by
 * `/api/payments/initiate` to re-verify the hold hasn't expired before it
 * trusts the client-reported seat selection (it does not trust the segment —
 * see the Serializable re-check there).
 */
export async function verifyLocksHeld(tripId: string, seatIds: string[], userId: string): Promise<boolean> {
  if (!seatIds.length) return false;
  const redis = getRedis();
  if (redis) {
    const now = Date.now();
    const pipeline = redis.pipeline();
    for (const seatId of seatIds) pipeline.hget(lockKey(tripId, seatId), userId);
    const raw = unwrapPipeline<string | null>(await pipeline.exec());
    return raw.length === seatIds.length && raw.every((v) => isLive(parseLockValue(v), now));
  }
  const locks = await prisma.seatLock.findMany({
    where: { tripId, seatId: { in: seatIds }, userId, expiresAt: { gte: new Date() } },
  });
  return locks.length === seatIds.length;
}

export type LockedSeatInfo = {
  userId: string;
  expiresAt: Date;
  boardingStopId: string | null;
  droppingStopId: string | null;
};

/**
 * All currently-held locks (any user) on the given seats for a trip — used by
 * `/api/schedules/[scheduleId]/seats` to mark seats LOCKED on the seat map.
 * `seatIds` must be the bus's full seat list (callers already have it on hand),
 * since Redis locks are keyed per seat and there's no trip-level index to scan.
 */
export async function listLockedSeats(tripId: string, seatIds: string[]): Promise<Map<string, LockedSeatInfo[]>> {
  const result = new Map<string, LockedSeatInfo[]>();
  if (!seatIds.length) return result;

  const redis = getRedis();
  if (redis) {
    const now = Date.now();
    const pipeline = redis.pipeline();
    for (const seatId of seatIds) pipeline.hgetall(lockKey(tripId, seatId));
    const raw = unwrapPipeline<Record<string, string>>(await pipeline.exec());
    seatIds.forEach((seatId, i) => {
      const hash = raw[i] ?? {};
      const entries: LockedSeatInfo[] = [];
      for (const [uid, rawVal] of Object.entries(hash)) {
        const decoded = parseLockValue(rawVal);
        if (isLive(decoded, now)) {
          entries.push({ userId: uid, expiresAt: new Date(decoded.expiresAtMs), boardingStopId: decoded.boardingStopId, droppingStopId: decoded.droppingStopId });
        }
      }
      if (entries.length) result.set(seatId, entries);
    });
    return result;
  }

  await prisma.seatLock.deleteMany({ where: { tripId, expiresAt: { lt: new Date() } } });
  const locks = await prisma.seatLock.findMany({
    where: { tripId, seatId: { in: seatIds }, expiresAt: { gte: new Date() } },
    select: { seatId: true, userId: true, expiresAt: true, boardingStopId: true, droppingStopId: true },
  });
  for (const l of locks) {
    const arr = result.get(l.seatId) ?? [];
    arr.push({ userId: l.userId, expiresAt: l.expiresAt, boardingStopId: l.boardingStopId, droppingStopId: l.droppingStopId });
    result.set(l.seatId, arr);
  }
  return result;
}

export async function getUserLock(
  tripId: string,
  userId: string
): Promise<{ seatIds: string[]; expiresAt: Date | null }> {
  const redis = getRedis();
  if (redis) {
    const now = Date.now();
    const prefix = `seatlock:${tripId}:`;
    const keys = await redis.keys(`${prefix}*`);
    if (!keys.length) return { seatIds: [], expiresAt: null };

    const pipeline = redis.pipeline();
    for (const k of keys) pipeline.hget(k, userId);
    const raw = unwrapPipeline<string | null>(await pipeline.exec());

    const seatIds: string[] = [];
    let minExpiryMs: number | null = null;
    keys.forEach((k, i) => {
      const v = parseLockValue(raw[i]);
      if (!isLive(v, now)) return;
      seatIds.push(k.slice(prefix.length));
      if (minExpiryMs === null || v.expiresAtMs < minExpiryMs) minExpiryMs = v.expiresAtMs;
    });
    return { seatIds, expiresAt: minExpiryMs !== null ? new Date(minExpiryMs) : null };
  }

  const locks = await prisma.seatLock.findMany({
    where: { tripId, userId, expiresAt: { gte: new Date() } },
  });

  return {
    seatIds: locks.map((l) => l.seatId),
    expiresAt: locks[0]?.expiresAt ?? null,
  };
}
