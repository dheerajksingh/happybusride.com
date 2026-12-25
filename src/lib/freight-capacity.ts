import { prisma } from "@/lib/prisma";
import type { Prisma, PrismaClient } from "@prisma/client";

export const DEFAULT_CAPACITY_KG = 500;
export const DEFAULT_CAPACITY_CM3 = 1_000_000;

export type TripCapacity = { capKg: number; capCm3: number; usedKg: number; usedCm3: number };

type Db = PrismaClient | Prisma.TransactionClient;

// Total cargo volume (cm³) from a schedule's configured freight spaces
// (Schedule.freightSpaces JSON: [{ label, lengthCm, widthCm, heightCm }]).
// Falls back to the default when a schedule defines no spaces. Weight has no
// per-schedule field, so it keeps DEFAULT_CAPACITY_KG.
export function spaceVolumeCm3(freightSpaces: unknown): number {
  if (!Array.isArray(freightSpaces) || freightSpaces.length === 0) return DEFAULT_CAPACITY_CM3;
  let total = 0;
  for (const s of freightSpaces as Array<Record<string, unknown>>) {
    const l = Number(s?.lengthCm) || 0;
    const w = Number(s?.widthCm) || 0;
    const h = Number(s?.heightCm) || 0;
    total += l * w * h;
  }
  return total > 0 ? total : DEFAULT_CAPACITY_CM3;
}

/**
 * Configured capacity and cargo already committed (CONFIRMED+ bookings) for
 * each trip. Shared by /api/freight/search (display only) and
 * freight-lock.ts (the authoritative pre-payment hold check) so the two can
 * never disagree about what "available" means.
 *
 * Pass `db` as the active `tx` when calling from inside a Serializable
 * transaction (the Postgres-fallback hold path) — reading through the plain
 * `prisma` client there would defeat the isolation the transaction exists
 * for.
 */
export async function getTripCapacity(tripIds: string[], db: Db = prisma): Promise<Map<string, TripCapacity>> {
  const result = new Map<string, TripCapacity>();
  if (!tripIds.length) return result;

  const trips = await db.trip.findMany({
    where: { id: { in: tripIds } },
    select: { id: true, schedule: { select: { freightSpaces: true } } },
  });

  for (const t of trips) {
    result.set(t.id, {
      capKg: DEFAULT_CAPACITY_KG,
      capCm3: spaceVolumeCm3(t.schedule.freightSpaces),
      usedKg: 0,
      usedCm3: 0,
    });
  }

  const usedLegs = await db.freightLeg.findMany({
    where: {
      tripId: { in: tripIds },
      booking: { status: { in: ["CONFIRMED", "IN_TRANSIT", "AT_AGENT", "AT_DESTINATION"] } },
    },
    include: { booking: { include: { items: true } } },
  });

  // A booking can have multiple legs on the same trip (e.g. an ORIGIN + FINAL
  // pair on a direct shipment), so count each booking's cargo once per trip.
  const counted = new Set<string>();
  for (const leg of usedLegs) {
    if (!leg.tripId) continue;
    const key = `${leg.tripId}|${leg.bookingId}`;
    if (counted.has(key)) continue;
    counted.add(key);
    const cap = result.get(leg.tripId);
    if (!cap) continue;
    for (const item of leg.booking.items) {
      cap.usedKg += Number(item.weightKg);
      cap.usedCm3 += item.lengthCm * item.breadthCm * item.heightCm;
    }
  }

  return result;
}
