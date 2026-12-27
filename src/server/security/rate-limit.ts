import { prisma } from "@/server/db/prisma";

type Bucket = { count: number; resetAt: number };

const buckets = new Map<string, Bucket>();

export const AUTH_RATE_LIMITS = {
  login: { limit: 8, windowMs: 15 * 60 * 1000 },
  register: { limit: 20, windowMs: 15 * 60 * 1000 },
  reset: { limit: 5, windowMs: 15 * 60 * 1000 },
  contact: { limit: 8, windowMs: 15 * 60 * 1000 },
  totp: { limit: 8, windowMs: 15 * 60 * 1000 },
} as const;

/** Local mailbox stands run the full Playwright suite from one address. Production stays at 20. */
export function registerRateLimit(env: Record<string, string | undefined> = process.env) {
  const mailbox = env.AUTH_DEV_MAILBOX?.trim();
  if (mailbox === "true" || mailbox === "1") {
    return { limit: 80, windowMs: AUTH_RATE_LIMITS.register.windowMs };
  }
  return AUTH_RATE_LIMITS.register;
}

export function trustedClientAddress(realIp: string | null | undefined) {
  return realIp?.trim() || "local";
}

export function consumeRateLimit(key: string, limit: number, windowMs: number, now = Date.now()) {
  const current = buckets.get(key);
  if (!current || current.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true, remaining: limit - 1 };
  }
  if (current.count >= limit) {
    return { ok: false, remaining: 0 };
  }
  current.count += 1;
  return { ok: true, remaining: limit - current.count };
}

export function rateLimitStore(env: Record<string, string | undefined> = process.env) {
  const configured = env.RATE_LIMIT_STORE?.trim();
  if (configured === "memory" || configured === "postgres") {
    return configured;
  }
  if (env.VITEST) {
    return "memory";
  }
  return "postgres";
}

export async function consumeDistributedRateLimit(
  key: string,
  limit: number,
  windowMs: number,
  now = Date.now(),
) {
  if (rateLimitStore() === "memory") {
    return consumeRateLimit(key, limit, windowMs, now);
  }

  const resetAt = new Date(now + windowMs);
  try {
    await prisma.$executeRaw`
      DELETE FROM "RateLimitBucket"
      WHERE "key" IN (
        SELECT "key"
        FROM "RateLimitBucket"
        WHERE "resetAt" <= ${new Date(now)}
        ORDER BY "resetAt" ASC
        LIMIT 500
      )
    `;
    const rows = await prisma.$queryRaw<Array<{ count: number; resetAt: Date }>>`
      INSERT INTO "RateLimitBucket" ("key", "count", "resetAt")
      VALUES (${key}, 1, ${resetAt})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN "RateLimitBucket"."resetAt" <= ${new Date(now)} THEN 1
          ELSE "RateLimitBucket"."count" + 1
        END,
        "resetAt" = CASE
          WHEN "RateLimitBucket"."resetAt" <= ${new Date(now)} THEN ${resetAt}
          ELSE "RateLimitBucket"."resetAt"
        END
      RETURNING "count", "resetAt"
    `;
    const count = rows[0]?.count ?? limit + 1;
    if (count > limit) {
      return { ok: false, remaining: 0 };
    }
    return { ok: true, remaining: Math.max(0, limit - count) };
  } catch {
    return { ok: false, remaining: 0 };
  }
}

export async function resetRateLimits() {
  buckets.clear();
  try {
    await prisma.rateLimitBucket.deleteMany();
  } catch {
    // Table may be absent in isolated unit tests that never migrate.
  }
}
