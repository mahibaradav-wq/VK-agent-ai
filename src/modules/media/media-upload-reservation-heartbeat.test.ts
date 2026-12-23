import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createMediaService } from "@/modules/media/media-service";
import { processMediaCleanup } from "@/modules/media/media-cleanup";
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
  const address = `upload-heartbeat.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

async function jobsFor(workspaceId: string) {
  return prisma.mediaCleanupJob.findMany({ where: { workspaceId } });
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

describe("upload reservation lease heartbeat (PostgreSQL)", () => {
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
  });

  it("scenario A: recovery cannot claim a slow put while heartbeat renews the lease", async () => {
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const owner = await registerOwner("scenario-a");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-upload-heartbeat-a-"));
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
      expect(await jobsFor(owner.workspaceId)).toHaveLength(1);
    });

    await new Promise((resolve) => setTimeout(resolve, 500));

    const summary = await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(summary).toMatchObject({ completed: 0, cancelled: 0, pending: 0 });
    expect(remove).not.toHaveBeenCalled();

    releasePut();
    const media = await uploadPromise;
    expect(media.storageKey).toContain(owner.workspaceId);
    expect(await jobsFor(owner.workspaceId)).toEqual([]);
    expect(remove).not.toHaveBeenCalled();
  });

  it("scenario B: stops heartbeat after put failure and runs safe compensation", async () => {
    const owner = await registerOwner("scenario-b");
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const { storage } = await (async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "polka-upload-heartbeat-b-"));
      const base = createLocalStorage(root);
      const put = vi.fn(async (_key: string, _bytes: Uint8Array, _contentType: string) => {
        await putGate;
        throw new Error("storage_put_failed");
      });
      const removeFn = vi.fn(async (key: string) => base.delete!(key));
      const storageDriver: StorageDriver = { ...base, put, delete: removeFn };
      return { storage: storageDriver };
    })();

    const uploadPromise = createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload);
    await vi.waitFor(async () => expect(await jobsFor(owner.workspaceId)).toHaveLength(1));
    releasePut();

    await expect(uploadPromise).rejects.toThrow("storage_put_failed");
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ status: "completed", storageDeleted: true });
  });

  it("scenario C: without heartbeat recovery may reclaim only after lease expiry", async () => {
    process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT = "0";
    process.env.UPLOAD_RESERVATION_MS = "300";
    const owner = await registerOwner("scenario-c");
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-upload-heartbeat-c-"));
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
    await vi.waitFor(async () => expect(await jobsFor(owner.workspaceId)).toHaveLength(1));
    const [job] = await jobsFor(owner.workspaceId);
    const leaseUntil = job!.leaseUntil!.getTime();

    while (Date.now() < leaseUntil - 40) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const earlySummary = await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(earlySummary.completed).toBe(0);
    expect(remove).not.toHaveBeenCalled();

    while (Date.now() < leaseUntil + 40) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const lateSummary = await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(lateSummary.completed).toBe(1);

    releasePut();
    await expect(uploadPromise).rejects.toThrow("media_upload_reservation_lost");
    expect(remove.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("scenario D: a uploader that lost the lease does not run backend compensation", async () => {
    const owner = await registerOwner("scenario-d");
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-upload-heartbeat-d-"));
    const base = createLocalStorage(root);
    const remove = vi.fn(async (key: string) => base.delete!(key));
    const storage: StorageDriver = {
      ...base,
      delete: remove,
      put: async (key, _bytes, _contentType) => {
        const [job] = await prisma.mediaCleanupJob.findMany({ where: { workspaceId: owner.workspaceId, storageKey: key } });
        await prisma.mediaCleanupJob.update({
          where: { id: job!.id },
          data: { leaseOwner: "competing-worker", leaseUntil: new Date(Date.now() + 60_000) },
        });
        await putGate;
        return { key, driver: "s3" as const };
      },
    };

    const uploadPromise = createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload);
    await vi.waitFor(async () => expect(await jobsFor(owner.workspaceId)).toHaveLength(1));
    releasePut();
    await expect(uploadPromise).rejects.toThrow(/^storage_put_mismatch:s3:/);
    expect(remove).not.toHaveBeenCalled();
  });

  it("scenario F: heartbeat renew and worker claim do not both win under a synchronized race", async () => {
    const owner = await registerOwner("scenario-f");
    let workerMayClaim!: () => void;
    const claimGate = new Promise<void>((resolve) => {
      workerMayClaim = resolve;
    });
    let releasePut!: () => void;
    const putGate = new Promise<void>((resolve) => {
      releasePut = resolve;
    });

    const root = await mkdtemp(path.join(os.tmpdir(), "polka-upload-heartbeat-f-"));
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
    await vi.waitFor(async () => expect(await jobsFor(owner.workspaceId)).toHaveLength(1));
    const [job] = await jobsFor(owner.workspaceId);

    const workerClaim = (async () => {
      await claimGate;
      return processMediaCleanup(prisma, storage, job!.id, "worker-race");
    })();

    await new Promise((resolve) => setTimeout(resolve, 250));
    workerMayClaim();
    const workerResult = await workerClaim;
    expect(["busy", "deferred", "lease_lost"]).toContain(workerResult.state);
    expect(remove).not.toHaveBeenCalled();

    releasePut();
    await uploadPromise;
    expect(remove).not.toHaveBeenCalled();
    expect(await jobsFor(owner.workspaceId)).toEqual([]);
  });
});