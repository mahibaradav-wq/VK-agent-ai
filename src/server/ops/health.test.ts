import { describe, expect, it } from "vitest";

import { GET as getHealth } from "@/app/api/health/route";
import { GET as getIntegrations } from "@/app/api/integrations/route";
import { GET as getLive } from "@/app/api/live/route";
import { GET as getReady } from "@/app/api/ready/route";
import { integrationStatus, redisRequired } from "@/server/ops/health";

describe("liveness and readiness split", () => {
  it("keeps liveness independent from database readiness", async () => {
    const live = await getLive();
    expect(live.status).toBe(200);
    expect(await live.json()).toEqual({ ok: true, live: true });
  });

  it("reports legacy health as db and storage only", async () => {
    const health = await getHealth();
    const body = (await health.json()) as { ok: boolean; db: string; storage: string };
    expect(body).toEqual({ ok: true, db: "up", storage: "up" });
    expect(health.status).toBe(200);
  });

  it("reports readiness with worker, redis and queue fields", async () => {
    const ready = await getReady();
    const body = (await ready.json()) as {
      ok: boolean;
      db: string;
      storage: string;
      redis: string;
      worker: string;
      queue: Record<string, number>;
    };
    expect(body.db).toBe("up");
    expect(body.storage).toBe("up");
    expect(["up", "skipped"]).toContain(body.redis);
    expect(["up", "down", "skipped"]).toContain(body.worker);
    expect(body.queue).toEqual(expect.any(Object));
  });

  it("keeps external integrations off the availability path", async () => {
    const response = await getIntegrations();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { ok: boolean; integrations: { socialPublishLive: boolean } };
    expect(body.ok).toBe(true);
    expect(body.integrations.socialPublishLive).toBe(false);
    expect(integrationStatus({ SOCIAL_PUBLISH_LIVE: "false" }).socialPublishLive).toBe(false);
    expect(redisRequired({ QUEUE_DRIVER: "inline" })).toBe(false);
    expect(redisRequired({ REDIS_URL: "redis://127.0.0.1:6379" })).toBe(true);
  });
});
