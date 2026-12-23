import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

describe("S3 storage client timeouts", () => {
  it("configures bounded HTTP timeouts so a hung delete cannot hold a worker slot forever", () => {
    const source = readFileSync(path.resolve(process.cwd(), "src/server/storage/s3-storage.ts"), "utf8");
    expect(source).toContain("NodeHttpHandler");
    expect(source).toMatch(/requestTimeout:\s*requestTimeoutMs/);
    expect(source).toMatch(/connectionTimeout:\s*5_000/);
    expect(source).toContain("S3_DELETE_REQUEST_TIMEOUT_MS = 60_000");
  });
});