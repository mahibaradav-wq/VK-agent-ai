import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";

import IORedis from "ioredis";

import { prisma } from "@/server/db/prisma";
import { workerHeartbeatPath } from "@/server/queue/heartbeat";

export const WORKER_HEARTBEAT_MAX_AGE_MS = 30_000;

export type CheckState = "up" | "down" | "skipped";

export async function localStorageReady() {
  if ((process.env.STORAGE_DRIVER ?? "local") === "s3") {
    return Boolean(
      process.env.S3_BUCKET?.trim() && process.env.S3_ACCESS_KEY?.trim() && process.env.S3_SECRET_KEY?.trim(),
    );
  }
  const dir = process.env.LOCAL_STORAGE_DIR ?? path.join(process.cwd(), "data/media");
  try {
    await access(dir, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function databaseReady() {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  }
}

export function redisRequired(env: Record<string, string | undefined> = process.env) {
  const driver = env.QUEUE_DRIVER?.trim() || (env.REDIS_URL?.trim() ? "redis" : "inline");
  return driver === "redis";
}

export async function redisReady(env: Record<string, string | undefined> = process.env) {
  if (!redisRequired(env)) {
    return "skipped" as const;
  }
  const url = env.REDIS_URL?.trim();
  if (!url) {
    return "down" as const;
  }
  const redis = new IORedis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 1_500,
    lazyConnect: true,
    enableOfflineQueue: false,
  });
  try {
    await redis.connect();
    const pong = await redis.ping();
    return pong === "PONG" ? ("up" as const) : ("down" as const);
  } catch {
    return "down" as const;
  } finally {
    redis.disconnect();
  }
}

export async function workerHeartbeatReady(
  env: Record<string, string | undefined> = process.env,
  now = Date.now(),
) {
  const required = env.READY_REQUIRE_WORKER === "true" || env.READY_REQUIRE_WORKER === "1";
  try {
    const row = await prisma.opsHeartbeat.findUnique({ where: { name: "worker" } });
    if (row) {
      const age = now - row.beatAt.getTime();
      if (age >= 0 && age < WORKER_HEARTBEAT_MAX_AGE_MS) {
        return "up" as const;
      }
      return required ? ("down" as const) : ("skipped" as const);
    }
  } catch {
    if (required) {
      return "down" as const;
    }
  }

  const filePath = workerHeartbeatPath(env);
  try {
    const info = await stat(filePath);
    const raw = (await readFile(filePath, "utf8")).trim();
    const stamped = Number(raw);
    const beatAt = Number.isFinite(stamped) ? stamped : info.mtimeMs;
    const age = now - beatAt;
    if (age >= 0 && age < WORKER_HEARTBEAT_MAX_AGE_MS) {
      return "up" as const;
    }
    return required ? ("down" as const) : ("skipped" as const);
  } catch {
    return required ? ("down" as const) : ("skipped" as const);
  }
}

export async function queueState() {
  try {
    const grouped = await prisma.publishJob.groupBy({
      by: ["status"],
      _count: { _all: true },
    });
    const counts: Record<string, number> = {};
    for (const row of grouped) {
      counts[row.status] = row._count._all;
    }
    return { ok: true as const, counts };
  } catch {
    return { ok: false as const, counts: {} as Record<string, number> };
  }
}

export function integrationStatus(env: Record<string, string | undefined> = process.env) {
  const livePublish = env.SOCIAL_PUBLISH_LIVE === "true";
  const liveAi = env.AI_LIVE_ENABLED === "true";
  return {
    socialPublishLive: livePublish,
    aiLiveEnabled: liveAi,
    telegram: env.TELEGRAM_BOT_TOKEN?.trim() ? "configured" : "unconfigured",
    vk: env.VK_ACCESS_TOKEN?.trim() || env.VK_GROUP_TOKEN?.trim() ? "configured" : "unconfigured",
    email: env.EMAIL_API_KEY?.trim() && env.EMAIL_API_URL?.trim() ? "configured" : "unconfigured",
    ai: env.AI_API_KEY?.trim() ? "configured" : "unconfigured",
    s3: (env.STORAGE_DRIVER ?? "local") === "s3" ? (env.S3_BUCKET?.trim() ? "configured" : "unconfigured") : "local",
  };
}

export async function readinessReport(env: Record<string, string | undefined> = process.env) {
  const db = (await databaseReady()) ? "up" : "down";
  const storage = (await localStorageReady()) ? "up" : "down";
  const redis = await redisReady(env);
  const worker = await workerHeartbeatReady(env);
  const queue = db === "up" ? await queueState() : { ok: false as const, counts: {} as Record<string, number> };
  const workerRequired = env.READY_REQUIRE_WORKER === "true" || env.READY_REQUIRE_WORKER === "1";
  const workerOk = worker === "up" || (!workerRequired && worker === "skipped");
  const redisOk = redis === "up" || redis === "skipped";
  const ok = db === "up" && storage === "up" && redisOk && workerOk && queue.ok;
  return {
    ok,
    db,
    storage,
    redis,
    worker,
    queue: queue.counts,
  };
}
