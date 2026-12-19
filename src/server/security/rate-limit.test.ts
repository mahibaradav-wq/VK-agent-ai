import { afterEach, describe, expect, it } from "vitest";

import {
  AUTH_RATE_LIMITS,
  consumeRateLimit,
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
});
