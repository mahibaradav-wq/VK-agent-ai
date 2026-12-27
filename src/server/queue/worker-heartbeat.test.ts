import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { workerHeartbeatPath, writeWorkerHeartbeat } from "@/server/queue/heartbeat";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("worker heartbeat", () => {
  it("defaults to the container heartbeat path", () => {
    expect(workerHeartbeatPath({})).toBe("/tmp/polka-worker-heartbeat");
    expect(workerHeartbeatPath({ WORKER_HEARTBEAT_PATH: " /tmp/custom-heartbeat " })).toBe("/tmp/custom-heartbeat");
  });

  it("writes a timestamp the compose healthcheck can age", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "polka-worker-heartbeat-"));
    dirs.push(dir);
    const file = path.join(dir, "heartbeat");
    await writeWorkerHeartbeat(file, 1_700_000_000_000);
    expect(await readFile(file, "utf8")).toBe("1700000000000\n");
  });
});
