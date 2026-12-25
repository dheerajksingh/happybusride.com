import { prisma } from "@/lib/prisma";
import { getRedis } from "@/lib/redis";
import { getTripCapacity } from "@/lib/freight-capacity";
import type Redis from "ioredis";

const HOLD_DURATION_MINUTES = 15;
const HOLD_TTL_SECONDS = HOLD_DURATION_MINUTES * 60;

// Abandoned-checkout grace period, same window as the hold itself — a
// PENDING_PAYMENT freight booking that outlives this is auto-cancelled so
// its capacity returns to the pool. Mirrors expireStalePendingBookings in
// seat-lock.ts.
const PENDING_TTL_MINUTES = 15;

export async function expireStalePendingFreightBookings(): Promise<void> {
  const cutoff = new Date(Date.now() - PENDING_TTL_MINUTES * 60 * 1000);
  await prisma.freightBooking.updateMany({
    where: {
      status: "PENDING_PAYMENT",
      createdAt: { lt: cutoff },
      NOT: { payment: { status: "SUCCESS" } },
    },
    data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: "Payment not completed in time" },
  });
}

function lockKey(tripId: string): string {
  return `freightlock:${tripId}`;
}

type RedisHoldValue = { kg: number; cm3: number; expiresAtMs: number };

/**
 * Atomically, across every trip a shipment's legs touch: sum this trip's
 * already-committed usage (passed in as `baseline`, computed in JS since Lua
 * can't query Postgres) plus every other live hold on it, and reject if
 * adding this request would exceed capacity on ANY of them — else record the
 * hold on ALL of them. Same one-Lua-script-per-multi-key approach as
 * seat-lock.ts's LOCK_SCRIPT, adapted for summed kg/cm3 instead of a binary
 * occupied/free seat.
 */
const HOLD_SCRIPT = `
local holderId = ARGV[1]
local reqKg = tonumber(ARGV[2])
local reqCm3 = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
local ttl = ARGV[5]
local baseline = cjson.decode(ARGV[6])
local value = ARGV[7]

for i = 1, #KEYS do
  local b = baseline[i]
  local lockedKg = 0
  local lockedCm3 = 0
  local entries = redis.call('HGETALL', KEYS[i])
  for j = 1, #entries, 2 do
    local field = entries[j]
    local raw = entries[j + 1]
    if field ~= holderId then
      local ok, decoded = pcall(cjson.decode, raw)
      if ok and decoded.expiresAtMs and tonumber(decoded.expiresAtMs) > now then
        lockedKg = lockedKg + tonumber(decoded.kg)
        lockedCm3 = lockedCm3 + tonumber(decoded.cm3)
      else
        redis.call('HDEL', KEYS[i], field)
      end
    end
  end
  if (b.usedKg + lockedKg + reqKg > b.capKg) or (b.usedCm3 + lockedCm3 + reqCm3 > b.capCm3) then
    return 0
  end
end

for i = 1, #KEYS do
  redis.call('HSET', KEYS[i], holderId, value)
  redis.call('EXPIRE', KEYS[i], ttl)
end

return 1
`;

const NO_SPACE_MESSAGE = "Not enough freight space available on one or more legs of this route.";

async function holdRedis(
  redis: Redis,
  tripIds: string[],
  kg: number,
  cm3: number,
  holderId: string,
): Promise<{ success: boolean; message?: string; expiresAt?: Date }> {
  const capacity = await getTripCapacity(tripIds);
  const baseline = tripIds.map((id) => {
    const c = capacity.get(id);
    return { capKg: c?.capKg ?? 0, capCm3: c?.capCm3 ?? 0, usedKg: c?.usedKg ?? 0, usedCm3: c?.usedCm3 ?? 0 };
  });

  const now = Date.now();
  const expiresAtMs = now + HOLD_TTL_SECONDS * 1000;
  const value: RedisHoldValue = { kg, cm3, expiresAtMs };
  const keys = tripIds.map(lockKey);

  const ok = await redis.eval(
    HOLD_SCRIPT,
    keys.length,
    ...keys,
    holderId,
    String(kg),
    String(cm3),
    String(now),
    String(HOLD_TTL_SECONDS),
    JSON.stringify(baseline),
    JSON.stringify(value),
  );

  if (Number(ok) !== 1) {
    return { success: false, message: NO_SPACE_MESSAGE };
  }
  return { success: true, expiresAt: new Date(expiresAtMs) };
}

async function holdPostgres(
  tripIds: string[],
  kg: number,
  cm3: number,
  holderId: string,
): Promise<{ success: boolean; message?: string; expiresAt?: Date }> {
  const expiresAt = new Date(Date.now() + HOLD_TTL_SECONDS * 1000);

  const run = () =>
    prisma.$transaction(async (tx) => {
      const now = new Date();

      // Drop globally-expired holds and this holder's prior holds on these
      // trips (so retrying / resubmitting the same booking is idempotent).
      await tx.freightLock.deleteMany({ where: { expiresAt: { lt: now } } });
      await tx.freightLock.deleteMany({ where: { tripId: { in: tripIds }, holderId } });

      const capacity = await getTripCapacity(tripIds, tx);

      const otherHolds = await tx.freightLock.findMany({
        where: { tripId: { in: tripIds }, expiresAt: { gte: now }, holderId: { not: holderId } },
        select: { tripId: true, weightKg: true, volumeCm3: true },
      });
      const lockedByTrip = new Map<string, { kg: number; cm3: number }>();
      for (const l of otherHolds) {
        const cur = lockedByTrip.get(l.tripId) ?? { kg: 0, cm3: 0 };
        cur.kg += Number(l.weightKg);
        cur.cm3 += l.volumeCm3;
        lockedByTrip.set(l.tripId, cur);
      }

      for (const tripId of tripIds) {
        const c = capacity.get(tripId);
        const locked = lockedByTrip.get(tripId) ?? { kg: 0, cm3: 0 };
        const usedKg = (c?.usedKg ?? 0) + locked.kg;
        const usedCm3 = (c?.usedCm3 ?? 0) + locked.cm3;
        if (usedKg + kg > (c?.capKg ?? 0) || usedCm3 + cm3 > (c?.capCm3 ?? 0)) {
          return { success: false as const, message: NO_SPACE_MESSAGE };
        }
      }

      await tx.freightLock.createMany({
        data: tripIds.map((tripId) => ({ tripId, holderId, weightKg: kg, volumeCm3: Math.round(cm3), expiresAt })),
      });

      return { success: true as const, expiresAt };
    }, { isolationLevel: "Serializable" });

  try {
    return await run();
  } catch (err: any) {
    if (err?.code === "P2034") {
      try { return await run(); } catch { /* fall through */ }
    }
    return { success: false, message: NO_SPACE_MESSAGE };
  }
}

/**
 * Hold freight capacity for a shipment across every trip its legs touch,
 * before the booking itself is created. A hold is a soft, advisory
 * reservation for UX/overselling prevention during checkout — it lives in
 * Redis when configured (TTL'd hash entries, checked/set atomically via Lua),
 * falling back to the FreightLock Postgres table (Serializable transaction)
 * when Redis isn't configured.
 *
 * Released explicitly once the booking is CONFIRMED (its own committed usage
 * then counts via getTripCapacity, so the hold's job is done — see
 * /api/freight/confirm). An abandoned hold just expires on its own TTL;
 * expireStalePendingFreightBookings keeps the PENDING_PAYMENT booking rows in
 * sync with that same window.
 */
export async function holdFreightCapacity(
  tripIds: string[],
  kg: number,
  cm3: number,
  holderId: string,
): Promise<{ success: boolean; message?: string; expiresAt?: Date }> {
  const uniqueTripIds = [...new Set(tripIds)];
  if (!uniqueTripIds.length) return { success: false, message: "No trips to hold capacity on." };

  await expireStalePendingFreightBookings();

  const redis = getRedis();
  if (redis) return holdRedis(redis, uniqueTripIds, kg, cm3, holderId);
  return holdPostgres(uniqueTripIds, kg, cm3, holderId);
}

export async function releaseFreightCapacity(tripIds: string[], holderId: string): Promise<void> {
  const uniqueTripIds = [...new Set(tripIds)];
  if (!uniqueTripIds.length) return;

  const redis = getRedis();
  if (redis) {
    const pipeline = redis.pipeline();
    for (const tripId of uniqueTripIds) pipeline.hdel(lockKey(tripId), holderId);
    await pipeline.exec();
    return;
  }
  await prisma.freightLock.deleteMany({ where: { tripId: { in: uniqueTripIds }, holderId } });
}
