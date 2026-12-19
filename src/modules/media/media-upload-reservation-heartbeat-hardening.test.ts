import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import {
  clampUploadReservationHeartbeatIntervalMs,
  configuredUploadReservationHeartbeatMs,
  startUploadReservationLeaseHeartbeat,
  uploadReservationLeaseHeadroomMs,
} from "@/modules/media/media-cleanup";
import { createMediaService } from "@/modules/media/media-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { StorageDriver } from "@/server/storage/types";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const upload = { filename: "pixel.png", declaredType: "image/png", bytes: png };

async function registerOwner(label: string) {
  const address = `upload-hb-hard.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

function saveUploadLeaseEnv() {
  return {
    UPLOAD_RESERVATION_MS: process.env.UPLOAD_RESERVATION_MS,
    UPLOAD_RESERVATION_HEARTBEAT_MS: process.env.UPLOAD_RESERVATION_HEARTBEAT_MS,
    MEDIA_UPLOAD_RESERVATION_HEARTBEAT: process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT,
  };
}

function restoreUploadLeaseEnv(saved: ReturnType<typeof saveUploadLeaseEnv>) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("upload reservation heartbeat hardening", () => {
  let envBackup: ReturnType<typeof saveUploadLeaseEnv>;

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(() => {
    envBackup = saveUploadLeaseEnv();
    process.env.UPLOAD_RESERVATION_MS = "400";
    process.env.UPLOAD_RESERVATION_HEARTBEAT_MS = "100";
    delete process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT;
  });

  afterEach(() => {
    restoreUploadLeaseEnv(envBackup);
    vi.restoreAllMocks();
  });

  it("clamps unsafe heartbeat interval relative to lease", () => {
    const leaseMs = 10_000;
    const max = leaseMs - uploadReservationLeaseHeadroomMs(leaseMs);
    expect(clampUploadReservationHeartbeatIntervalMs(leaseMs, max)).toBeLessThan(max);
    expect(clampUploadReservationHeartbeatIntervalMs(leaseMs, max + 100)).toBeLessThan(max);

    process.env.UPLOAD_RESERVATION_HEARTBEAT_MS = "99999";
    const resolved = configuredUploadReservationHeartbeatMs(leaseMs);
    expect(resolved).toBeGreaterThan(0);
    expect(resolved).toBeLessThan(max);
  });

  it("disables heartbeat only when MEDIA_UPLOAD_RESERVATION_HEARTBEAT=0", () => {
    process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT = "0";
    expect(configuredUploadReservationHeartbeatMs(400)).toBe(0);

    process.env.UPLOAD_RESERVATION_HEARTBEAT_MS = "not-a-number";
    delete process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT;
    expect(configuredUploadReservationHeartbeatMs(400)).toBeGreaterThan(0);
  });

  it("fail-closed when renew throws: no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);

    try {
      const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
        intervalMs: 30,
        leaseMs: 500,
        renew: async () => {
          throw new Error("db_unreachable");
        },
      });

      await vi.waitFor(() => expect(heartbeat.leaseHeld()).toBe(false));
      const stopped = await heartbeat.stop();
      expect(stopped.leaseHeld).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("stop waits for in-flight renew and returns correct lease state", async () => {
    let releaseRenew!: () => void;
    const renewGate = new Promise<void>((resolve) => {
      releaseRenew = resolve;
    });
    let renewStarted = false;

    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 20,
      leaseMs: 500,
      renew: async () => {
        renewStarted = true;
        await renewGate;
        return true;
      },
    });

    await vi.waitFor(() => expect(renewStarted).toBe(true));
    const stopPromise = heartbeat.stop();
    let stopResolved = false;
    void stopPromise.then(() => {
      stopResolved = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stopResolved).toBe(false);

    releaseRenew();
    const result = await stopPromise;
    expect(result.leaseHeld).toBe(true);
    expect(stopResolved).toBe(true);
  });

  it("does not start a second parallel renew while one is in flight", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });

    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 25,
      leaseMs: 5_000,
      renew: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await slowGate;
        inFlight -= 1;
        return true;
      },
    });

    await vi.waitFor(() => expect(maxInFlight).toBeGreaterThanOrEqual(1));
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(maxInFlight).toBe(1);

    releaseSlow();
    await heartbeat.stop();
  });

  it("does not schedule another tick when renew returns false", async () => {
    let renewCount = 0;
    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 25,
      leaseMs: 500,
      renew: async () => {
        renewCount += 1;
        return false;
      },
    });

    await vi.waitFor(() => expect(heartbeat.leaseHeld()).toBe(false));
    const countAtLoss = renewCount;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(renewCount).toBe(countAtLoss);
    const stopped = await heartbeat.stop();
    expect(stopped.leaseHeld).toBe(false);
  });

  it("does not schedule another tick when renew throws", async () => {
    let renewCount = 0;
    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 25,
      leaseMs: 500,
      renew: async () => {
        renewCount += 1;
        throw new Error("db_down");
      },
    });

    await vi.waitFor(() => expect(heartbeat.leaseHeld()).toBe(false));
    const countAtLoss = renewCount;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(renewCount).toBe(countAtLoss);
    expect(await heartbeat.stop()).toEqual({ leaseHeld: false });
  });

  it("finishes in-flight renew after lease loss without restoring leaseHeld", async () => {
    let releaseRenew!: () => void;
    const renewGate = new Promise<void>((resolve) => {
      releaseRenew = resolve;
    });
    let renewCount = 0;

    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 25,
      leaseMs: 500,
      renew: async () => {
        renewCount += 1;
        await renewGate;
        return false;
      },
    });

    await vi.waitFor(() => expect(renewCount).toBe(1));
    releaseRenew();
    await vi.waitFor(() => expect(heartbeat.leaseHeld()).toBe(false));
    const countAfterFirst = renewCount;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(renewCount).toBe(countAfterFirst);
    expect(await heartbeat.stop()).toEqual({ leaseHeld: false });
  });

  it("simulated long put after lease loss does not trigger further renewals", async () => {
    let renewCount = 0;
    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 30,
      leaseMs: 500,
      renew: async () => {
        renewCount += 1;
        if (renewCount === 1) {
          return false;
        }
        return true;
      },
    });

    await vi.waitFor(() => expect(heartbeat.leaseHeld()).toBe(false));
    const frozen = renewCount;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(renewCount).toBe(frozen);
    expect(heartbeat.leaseHeld()).toBe(false);
    await heartbeat.stop();
  });

  it("does not schedule renewals after stop/finalize", async () => {
    let renewCount = 0;
    const heartbeat = startUploadReservationLeaseHeartbeat(prisma, "unused-job", "owner", {
      intervalMs: 25,
      leaseMs: 500,
      renew: async () => {
        renewCount += 1;
        return true;
      },
    });

    await vi.waitFor(() => expect(renewCount).toBeGreaterThanOrEqual(1));
    await heartbeat.stop();
    const afterStop = renewCount;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(renewCount).toBe(afterStop);
  });

  it("integration: failed renew tick loses lease without backend delete or MediaAsset", async () => {
    const owner = await registerOwner("renew-fail");
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-hb-renew-fail-"));
    const base = createLocalStorage(root);
    const remove = vi.fn(async (key: string) => base.delete!(key));
    const storage: StorageDriver = {
      ...base,
      delete: remove,
      put: async (key, bytes, contentType) => {
        await putGate;
        return base.put(key, bytes, contentType);
      },
    };

    const uploadPromise = createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload);
    await vi.waitFor(async () => {
      const jobs = await prisma.mediaCleanupJob.findMany({ where: { workspaceId: owner.workspaceId } });
      expect(jobs).toHaveLength(1);
    });

    const [job] = await prisma.mediaCleanupJob.findMany({ where: { workspaceId: owner.workspaceId } });
    await prisma.mediaCleanupJob.update({
      where: { id: job!.id },
      data: { leaseOwner: "another-worker", leaseUntil: new Date(Date.now() + 60_000) },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    releasePut();

    await expect(uploadPromise).rejects.toThrow("media_upload_reservation_lost");
    expect(remove).not.toHaveBeenCalled();
    const assets = await prisma.mediaAsset.findMany({ where: { workspaceId: owner.workspaceId } });
    expect(assets).toHaveLength(0);
    const updated = await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: job!.id } });
    expect(updated.leaseOwner).toBe("another-worker");
    expect(updated.status).toBe("processing");
  });

  it("integration: after lease loss uploader does not mutate reservation owned by another worker", async () => {
    const owner = await registerOwner("renew-loss-recovery");
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });

    const root = await mkdtemp(path.join(os.tmpdir(), "polka-hb-recovery-"));
    const base = createLocalStorage(root);
    const remove = vi.fn(async (key: string) => base.delete!(key));
    const storage: StorageDriver = {
      ...base,
      delete: remove,
      put: async (key, bytes, contentType) => {
        await putGate;
        return base.put(key, bytes, contentType);
      },
    };

    const uploadPromise = createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload);
    await vi.waitFor(async () => {
      expect(await prisma.mediaCleanupJob.count({ where: { workspaceId: owner.workspaceId } })).toBe(1);
    });

    const [job] = await prisma.mediaCleanupJob.findMany({ where: { workspaceId: owner.workspaceId } });
    await prisma.mediaCleanupJob.update({
      where: { id: job!.id },
      data: {
        leaseOwner: "recovery-worker",
        leaseUntil: new Date(Date.now() + 60_000),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 150));

    releasePut();
    await expect(uploadPromise).rejects.toThrow("media_upload_reservation_lost");
    expect(remove).not.toHaveBeenCalled();

    const updated = await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: job!.id } });
    expect(updated.leaseOwner).toBe("recovery-worker");
    expect(updated.status).toBe("processing");
  });

  it("integration: successful upload clears reservation after heartbeat stop", async () => {
    const owner = await registerOwner("finalize-barrier");
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });

    const root = await mkdtemp(path.join(os.tmpdir(), "polka-hb-finalize-"));
    const base = createLocalStorage(root);
    const storage: StorageDriver = {
      ...base,
      put: async (key, bytes, contentType) => {
        await putGate;
        return base.put(key, bytes, contentType);
      },
    };

    const uploadPromise = createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload);
    await vi.waitFor(async () => {
      expect(await prisma.mediaCleanupJob.count({ where: { workspaceId: owner.workspaceId } })).toBe(1);
    });

    releasePut();
    const media = await uploadPromise;
    expect(media.storageKey).toContain(owner.workspaceId);
    expect(await prisma.mediaCleanupJob.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
  });
});