// Per-IP rate limiting for the public chat endpoint.
//
// Production (Vercel serverless): when Upstash Redis REST credentials are
// configured (UPSTASH_REDIS_REST_URL/TOKEN, or the legacy Vercel KV names
// KV_REST_API_URL/TOKEN), limits are enforced in Redis, so they hold
// across serverless instances. Without those credentials an in-memory
// limiter is used instead: that still bounds abuse per running instance
// (local development, single-node deploys) but resets on cold starts and
// is not shared between instances - configure Upstash for production.
//
// The in-memory limiter is also used as a fallback if the Redis backend
// errors, so chat stays available (and still bounded per instance)
// during a Redis outage instead of failing open completely.

import { createHash } from "node:crypto";

export interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the caller may retry (0 when allowed). */
  retryAfterSeconds: number;
  backend: "upstash" | "memory";
}

export interface MemoryRateLimiter {
  check(key: string): {
    success: boolean;
    remaining: number;
    retryAfterSeconds: number;
  };
}

const MAX_TRACKED_KEYS = 10_000;

/** Fixed-window in-memory limiter. Exported for testing. */
export function createMemoryRateLimiter(options: {
  limit: number;
  windowMs: number;
}): MemoryRateLimiter {
  const buckets = new Map<string, { count: number; windowStart: number }>();

  return {
    check(key) {
      const now = Date.now();
      let bucket = buckets.get(key);

      if (!bucket || now - bucket.windowStart >= options.windowMs) {
        if (!bucket && buckets.size >= MAX_TRACKED_KEYS) {
          // Bound memory: evict the oldest window.
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
        bucket = { count: 0, windowStart: now };
        buckets.set(key, bucket);
      }

      bucket.count += 1;

      if (bucket.count > options.limit) {
        return {
          success: false,
          remaining: 0,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil((bucket.windowStart + options.windowMs - now) / 1000)
          ),
        };
      }

      return {
        success: true,
        remaining: options.limit - bucket.count,
        retryAfterSeconds: 0,
      };
    },
  };
}

const limitPerMinute = (() => {
  const parsed = Number(process.env.KOPPUGPT_RATE_LIMIT_PER_MINUTE);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.floor(parsed)
    : 20;
})();

const memoryLimiter = createMemoryRateLimiter({
  limit: limitPerMinute,
  windowMs: 60_000,
});

type UpstashRatelimit = {
  limit: (
    key: string
  ) => Promise<{ success: boolean; remaining: number; reset: number }>;
};

let upstashPromise: Promise<UpstashRatelimit | null> | undefined;

function loadUpstashLimiter(): Promise<UpstashRatelimit | null> {
  if (!upstashPromise) {
    upstashPromise = (async () => {
      const url =
        process.env.UPSTASH_REDIS_REST_URL ||
        process.env.KV_REST_API_URL;
      const token =
        process.env.UPSTASH_REDIS_REST_TOKEN ||
        process.env.KV_REST_API_TOKEN;

      if (!url || !token) {
        // Loud, once: a production deploy without shared-store
        // credentials is protected only per-instance (limits reset on
        // cold starts and differ across serverless instances).
        if (process.env.NODE_ENV === "production") {
          console.warn(
            "koppugpt_rate_limit_memory_only: UPSTASH_REDIS_REST_URL/TOKEN " +
              "(or KV_REST_API_URL/TOKEN) not configured; per-IP limits " +
              "are per-instance only. Configure Upstash/Vercel KV for " +
              "production rate limiting."
          );
        }
        return null;
      }

      try {
        const [{ Redis }, { Ratelimit }] = await Promise.all([
          import("@upstash/redis"),
          import("@upstash/ratelimit"),
        ]);
        return new Ratelimit({
          redis: new Redis({ url, token }),
          limiter: Ratelimit.slidingWindow(limitPerMinute, "60 s"),
          prefix: "koppugpt:chat",
        }) as unknown as UpstashRatelimit;
      } catch (error) {
        console.warn(
          "koppugpt_rate_limit_init_failed",
          error instanceof Error ? error.name : "unknown_error"
        );
        return null;
      }
    })();
  }
  return upstashPromise;
}

/** Best-effort client IP for limiting. Behind Vercel, x-forwarded-for is set by the platform. */
export function getClientIp(headers: Headers): string {
  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }

  return (
    headers.get("x-real-ip") ||
    headers.get("cf-connecting-ip") ||
    "unknown"
  );
}

export async function checkRateLimit(
  key: string
): Promise<RateLimitResult> {
  // Hash the client IP before using it as a limiter key: rate limiting
  // needs stable buckets, not raw IP addresses stored in Redis/memory.
  // createHash is imported once at module scope (not dynamically per
  // request) so the hot path pays no dynamic-import overhead.
  const hashedKey = createHash("sha256").update(key).digest("hex");

  const limiter = await loadUpstashLimiter();

  if (limiter) {
    try {
      const result = await limiter.limit(hashedKey);
      return {
        success: result.success,
        limit: limitPerMinute,
        remaining: Math.max(0, result.remaining),
        retryAfterSeconds: result.success
          ? 0
          : Math.max(
              1,
              Math.ceil((result.reset - Date.now()) / 1000)
            ),
        backend: "upstash",
      };
    } catch (error) {
      // Fall through to the per-instance limiter rather than failing
      // open or taking chat down with the Redis backend.
      console.warn(
        "koppugpt_rate_limit_upstash_error",
        error instanceof Error ? error.name : "unknown_error"
      );
    }
  }

  const memory = memoryLimiter.check(hashedKey);
  return {
    success: memory.success,
    limit: limitPerMinute,
    remaining: memory.remaining,
    retryAfterSeconds: memory.retryAfterSeconds,
    backend: "memory",
  };
}
