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
  afterEach(async () => {
    await resetRateLimits();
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

  it("removes expired postgres buckets during rate limit checks", async () => {
    const previous = process.env.RATE_LIMIT_STORE;
    process.env.RATE_LIMIT_STORE = "postgres";
    const key = `expired:${Date.now()}`;
    try {
      await prisma.rateLimitBucket.create({
        data: { key, count: 1, resetAt: new Date(Date.now() - 60_000) },
      });
      await consumeDistributedRateLimit(`active:${key}`, 2, 60_000, Date.now());
      expect(await prisma.rateLimitBucket.findUnique({ where: { key } })).toBeNull();
    } finally {
      if (previous === undefined) delete process.env.RATE_LIMIT_STORE;
      else process.env.RATE_LIMIT_STORE = previous;
    }
  });

  it("shares a postgres counter across callers", async () => {
    const previous = process.env.RATE_LIMIT_STORE;
    process.env.RATE_LIMIT_STORE = "postgres";
    try {
      const key = `login:dist:${Date.now()}`;
      expect((await consumeDistributedRateLimit(key, 2, 60_000, Date.now())).ok).toBe(true);
      expect((await consumeDistributedRateLimit(key, 2, 60_000, Date.now())).ok).toBe(true);
      expect((await consumeDistributedRateLimit(key, 2, 60_000, Date.now())).ok).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.RATE_LIMIT_STORE;
      else process.env.RATE_LIMIT_STORE = previous;
    }
  });
});
