import { afterEach, describe, expect, it } from "vitest";

import { prisma } from "@/server/db/prisma";

import {
  AUTH_RATE_LIMITS,
  consumeDistributedRateLimit,
  consumeRateLimit,
  rateLimitStore,
  registerRateLimit,
  resetRateLimits,
  trustedClientAddress,
} from "@/server/security/rate-limit";

describe("auth rate limit", () => {
  afterEach(() => {
    resetRateLimits();
  });

  it("uses only the proxy-provided client address and has a local fallback", () => {
    expect(trustedClientAddress("203.0.113.10")).toBe("203.0.113.10");
    expect(trustedClientAddress("  203.0.113.10  ")).toBe("203.0.113.10");
    expect(trustedClientAddress(null)).toBe("local");
    expect(trustedClientAddress("")).toBe("local");
  });

  it("allows requests under the limit and blocks the next", () => {
    expect(consumeRateLimit("login:test", 2, 60_000, 1_000).ok).toBe(true);
    expect(consumeRateLimit("login:test", 2, 60_000, 1_100).ok).toBe(true);
    expect(consumeRateLimit("login:test", 2, 60_000, 1_200).ok).toBe(false);
  });

  it("resets after the window", () => {
    expect(consumeRateLimit("login:window", 1, 1_000, 5_000).ok).toBe(true);
    expect(consumeRateLimit("login:window", 1, 1_000, 5_500).ok).toBe(false);
    expect(consumeRateLimit("login:window", 1, 1_000, 6_001).ok).toBe(true);
  });

  it("keeps the production register cap and raises it only for the local mailbox stand", () => {
    expect(registerRateLimit({}).limit).toBe(AUTH_RATE_LIMITS.register.limit);
    expect(registerRateLimit({ AUTH_DEV_MAILBOX: "false" }).limit).toBe(20);
    expect(registerRateLimit({ AUTH_DEV_MAILBOX: "true" }).limit).toBe(80);
  });

  it("keeps Vitest on the in-memory store and uses postgres otherwise", () => {
    expect(rateLimitStore({ VITEST: "true" })).toBe("memory");
    expect(rateLimitStore({ RATE_LIMIT_STORE: "postgres" })).toBe("postgres");
    expect(rateLimitStore({})).toBe("postgres");
  });

  it("cleans expired postgres buckets in bounded batches and uses the resetAt index", async () => {
    const previous = process.env.RATE_LIMIT_STORE;
    process.env.RATE_LIMIT_STORE = "postgres";
    const prefix = `expired-batch:${Date.now()}:`;
    const activeKey = `active:${prefix}`;
    const now = Date.now();
    try {
      await prisma.rateLimitBucket.createMany({
        data: Array.from({ length: 505 }, (_, index) => ({
          key: `${prefix}${index}`,
          count: 1,
          resetAt: new Date(now - 60_000),
        })),
      });
      await consumeDistributedRateLimit(activeKey, 2, 60_000, now);
      expect(await prisma.rateLimitBucket.count({ where: { key: { startsWith: prefix } } })).toBe(5);

      const indexes = await prisma.$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = current_schema()
          AND tablename = 'RateLimitBucket'
          AND indexname = 'RateLimitBucket_resetAt_idx'
      `;
      expect(indexes.map((row) => row.indexname)).toContain("RateLimitBucket_resetAt_idx");

      const plan = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL enable_seqscan = off");
        return tx.$queryRaw<Array<{ "QUERY PLAN": unknown }>>`
          EXPLAIN (FORMAT JSON)
          SELECT "key"
          FROM "RateLimitBucket"
          WHERE "resetAt" <= ${new Date(now)}
          ORDER BY "resetAt" ASC
          LIMIT 500
        `;
      });
      expect(JSON.stringify(plan)).toContain("RateLimitBucket_resetAt_idx");
    } finally {
      await prisma.rateLimitBucket.deleteMany({
        where: { OR: [{ key: { startsWith: prefix } }, { key: activeKey }] },
      });
      if (previous === undefined) delete process.env.RATE_LIMIT_STORE;
      else process.env.RATE_LIMIT_STORE = previous;
    }
  });

  it("shares a postgres counter across callers", async () => {
    const previous = process.env.RATE_LIMIT_STORE;
    const key = `login:dist:${Date.now()}`;
    process.env.RATE_LIMIT_STORE = "postgres";
    try {
      expect((await consumeDistributedRateLimit(key, 2, 60_000, Date.now())).ok).toBe(true);
      expect((await consumeDistributedRateLimit(key, 2, 60_000, Date.now())).ok).toBe(true);
      expect((await consumeDistributedRateLimit(key, 2, 60_000, Date.now())).ok).toBe(false);
    } finally {
      await prisma.rateLimitBucket.deleteMany({ where: { key } });
      if (previous === undefined) delete process.env.RATE_LIMIT_STORE;
      else process.env.RATE_LIMIT_STORE = previous;
    }
  });
});
