import Redis from "ioredis";

let _redis: Redis | null = null;
let _attempted = false;

/** Returns a Redis client, or null if REDIS_URL is not configured. */
export function getRedis(): Redis | null {
  if (_attempted) return _redis;
  _attempted = true;

  const url = process.env.REDIS_URL;
  if (!url) {
    console.warn("[redis] REDIS_URL not set — Redis disabled, falling back to DB.");
    return null;
  }

  // maxRetriesPerRequest: 1 — fail fast and fall back rather than hang the
  // request if Redis is briefly unreachable; callers already treat Redis as
  // best-effort (cache) or have a Postgres fallback path (seat locks).
  _redis = new Redis(url, { maxRetriesPerRequest: 1, lazyConnect: true });
  _redis.on("error", (err) => console.error("[redis] connection error", err));
  return _redis;
}
