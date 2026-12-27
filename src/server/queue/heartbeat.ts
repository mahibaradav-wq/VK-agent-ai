import { writeFile } from "node:fs/promises";

import { prisma } from "@/server/db/prisma";

export function workerHeartbeatPath(env: Record<string, string | undefined> = process.env) {
  return env.WORKER_HEARTBEAT_PATH?.trim() || "/tmp/polka-worker-heartbeat";
}

export async function writeWorkerHeartbeat(filePath = workerHeartbeatPath(), now = Date.now()) {
  await writeFile(filePath, `${now}\n`, { mode: 0o600 });
  try {
    await prisma.opsHeartbeat.upsert({
      where: { name: "worker" },
      create: { name: "worker", beatAt: new Date(now) },
      update: { beatAt: new Date(now) },
    });
  } catch {
    // File heartbeat remains the Compose healthcheck source if the table is unavailable.
  }
}
