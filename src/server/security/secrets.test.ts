import { describe, expect, it } from "vitest";

import { contentSecurityPolicy } from "@/server/security/csp";
import { securityHeaders } from "@/server/security/headers";
import {
  SECRET_LEAK_RE,
  assertAuthSecret,
  assertNoSecretLeak,
  assertProductionCabinetGuards,
  assertStagingGuards,
} from "@/server/security/secrets";

describe("security invariants", () => {
  it("requires a non-placeholder AUTH_SECRET", () => {
    expect(() => assertAuthSecret("short")).toThrow(/минимум 32/);
    expect(() => assertAuthSecret("replace-with-a-long-random-string-value")).toThrow(/заглушкой/);
    expect(() => assertAuthSecret("a".repeat(32))).not.toThrow();
  });

  it("flags secret-shaped text and accepts ordinary pages", () => {
    expect(SECRET_LEAK_RE.test("AUTH_SECRET=abc")).toBe(true);
    expect(SECRET_LEAK_RE.test("whsec_live_example")).toBe(true);
    expect(() => assertNoSecretLeak("Требуется настройка интеграции")).not.toThrow();
    expect(() => assertNoSecretLeak("Bearer abcdefghi")).toThrow(/секрет/);
  });

  it("requires a dedicated token key and closed mailbox in production cabinet mode", () => {
    const previous = {
      secret: process.env.AUTH_SECRET,
      token: process.env.TOKEN_ENCRYPTION_KEY,
      mailbox: process.env.AUTH_DEV_MAILBOX,
      live: process.env.AI_LIVE_ENABLED,
      limit: process.env.AI_MONTHLY_HARD_LIMIT,
    };
    try {
      process.env.AUTH_SECRET = "a".repeat(32);
      delete process.env.TOKEN_ENCRYPTION_KEY;
      expect(() => assertProductionCabinetGuards()).toThrow(/TOKEN_ENCRYPTION_KEY/);
      process.env.TOKEN_ENCRYPTION_KEY = "a".repeat(32);
      expect(() => assertProductionCabinetGuards()).toThrow(/отличаться/);
      process.env.TOKEN_ENCRYPTION_KEY = "b".repeat(32);
      process.env.AUTH_DEV_MAILBOX = "true";
      expect(() => assertProductionCabinetGuards()).toThrow(/AUTH_DEV_MAILBOX/);
      process.env.AUTH_DEV_MAILBOX = "";
      process.env.AI_LIVE_ENABLED = "true";
      delete process.env.AI_MONTHLY_HARD_LIMIT;
      expect(() => assertProductionCabinetGuards()).toThrow(/AI_MONTHLY_HARD_LIMIT/);
      process.env.AI_LIVE_ENABLED = "";
      expect(() => assertProductionCabinetGuards()).not.toThrow();
    } finally {
      restoreEnv("AUTH_SECRET", previous.secret);
      restoreEnv("TOKEN_ENCRYPTION_KEY", previous.token);
      restoreEnv("AUTH_DEV_MAILBOX", previous.mailbox);
      restoreEnv("AI_LIVE_ENABLED", previous.live);
      restoreEnv("AI_MONTHLY_HARD_LIMIT", previous.limit);
    }
  });

  it("keeps staging isolated from live publish, paid AI, and foreign databases", () => {
    const safe = {
      POLKA_STAGING: "true",
      AUTH_SECRET: "a".repeat(32),
      TOKEN_ENCRYPTION_KEY: "b".repeat(32),
      DATABASE_URL: "postgresql://polka:staging-pass@postgres:5432/polka_staging",
      SOCIAL_PUBLISH_LIVE: "false",
      AI_LIVE_ENABLED: "false",
      AUTH_DEV_MAILBOX: "true",
    };
    expect(() => assertStagingGuards(safe)).not.toThrow();
    expect(() => assertStagingGuards({ ...safe, SOCIAL_PUBLISH_LIVE: "true" })).toThrow(/SOCIAL_PUBLISH_LIVE/);
    expect(() => assertStagingGuards({ ...safe, AI_LIVE_ENABLED: "true" })).toThrow(/AI_LIVE_ENABLED/);
    expect(() =>
      assertStagingGuards({
        ...safe,
        DATABASE_URL: "postgresql://polka:staging-pass@db.example:5432/polka_staging",
      }),
    ).toThrow(/PostgreSQL/);
    expect(() =>
      assertStagingGuards({
        ...safe,
        DATABASE_URL: "postgresql://polka:staging-pass@postgres:5432/polka_social",
      }),
    ).toThrow(/polka_staging/);
    expect(() => assertStagingGuards({ ...safe, POLKA_STAGING: "false" })).toThrow(/POLKA_STAGING/);
    expect(() =>
      assertStagingGuards({
        ...safe,
        AUTH_URL: "https://24dom-po-polochkam.ru",
      }),
    ).toThrow(/production-домен/);
  });

  it("declares clickjacking headers and a nonce CSP without unsafe-inline", () => {
    const names = securityHeaders.map((item) => item.key);
    expect(names).not.toContain("Content-Security-Policy");
    expect(names).toContain("X-Frame-Options");
    expect(securityHeaders.find((item) => item.key === "X-Frame-Options")?.value).toBe("DENY");
    const csp = contentSecurityPolicy("testnonce", { NODE_ENV: "production" });
    expect(csp).toContain("script-src 'self' 'nonce-testnonce' 'strict-dynamic'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).toContain("frame-ancestors 'none'");
  });
});

function restoreEnv(name: string, previous: string | undefined) {
  if (previous === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = previous;
  }
}
