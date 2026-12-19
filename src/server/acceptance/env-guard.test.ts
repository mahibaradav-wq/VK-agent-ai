import { describe, expect, it } from "vitest";

import {
  assertAcceptanceEnvironment,
  assertSafeForDestructiveReset,
  inspectAcceptanceEnvironment,
} from "@/server/acceptance/env-guard";

const safeEnv = {
  DATABASE_URL: "postgresql://polka:polka_dev_password@localhost:5432/polka_social",
  AUTH_URL: "http://127.0.0.1:3000",
  STORAGE_DRIVER: "local",
  LOCAL_STORAGE_DIR: "./data/media",
  SOCIAL_PUBLISH_LIVE: "false",
  AI_LIVE_ENABLED: "false",
};

describe("acceptance environment guard", () => {
  it("accepts the local isolated test database", () => {
    const report = inspectAcceptanceEnvironment(safeEnv);
    expect(report.ok).toBe(true);
    expect(report.databaseHost).toBe("localhost");
    expect(report.databaseName).toBe("polka_social");
  });

  it("refuses production-like database hosts and names", () => {
    expect(
      inspectAcceptanceEnvironment({
        ...safeEnv,
        DATABASE_URL: "postgresql://polka:secret@db.production.example:5432/polka_social",
      }).ok,
    ).toBe(false);
    expect(
      inspectAcceptanceEnvironment({
        ...safeEnv,
        DATABASE_URL: "postgresql://polka:secret@localhost:5432/polka_prod",
      }).errors.join(" "),
    ).toMatch(/not an allowed acceptance database/);
    expect(
      inspectAcceptanceEnvironment({
        ...safeEnv,
        DATABASE_URL: "postgresql://app:secret@mydb.abcdefgh.eu-west-1.rds.amazonaws.com:5432/polka_social",
      }).ok,
    ).toBe(false);
  });

  it("refuses live publish, paid AI, production node env, and remote Redis", () => {
    expect(inspectAcceptanceEnvironment({ ...safeEnv, SOCIAL_PUBLISH_LIVE: "true" }).ok).toBe(false);
    expect(inspectAcceptanceEnvironment({ ...safeEnv, AI_LIVE_ENABLED: "true" }).ok).toBe(false);
    expect(inspectAcceptanceEnvironment({ ...safeEnv, AI_API_KEY: "sk-test-not-real" }).ok).toBe(false);
    expect(inspectAcceptanceEnvironment({ ...safeEnv, NODE_ENV: "production" }).ok).toBe(false);
    expect(
      inspectAcceptanceEnvironment({
        ...safeEnv,
        REDIS_URL: "redis://cache.production.example:6379",
      }).ok,
    ).toBe(false);
    expect(
      inspectAcceptanceEnvironment({
        ...safeEnv,
        STORAGE_DRIVER: "s3",
        S3_ENDPOINT: "https://s3.amazonaws.com",
      }).ok,
    ).toBe(false);
  });

  it("refuses destructive reset when the environment is unsafe", () => {
    expect(() =>
      assertSafeForDestructiveReset({
        ...safeEnv,
        DATABASE_URL: "postgresql://polka:secret@db.internal:5432/polka_social",
      }),
    ).toThrow(/refused|not local/i);
    expect(() => assertAcceptanceEnvironment(safeEnv)).not.toThrow();
  });
});
