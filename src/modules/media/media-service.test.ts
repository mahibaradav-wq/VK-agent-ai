import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createMediaService } from "@/modules/media/media-service";
import { withDbFault, type DbFault } from "@/server/db/db-fault.testing";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { StorageDriver } from "@/server/storage/types";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function faultyDb(fault: DbFault) {
  return withDbFault(prisma, fault);
}

async function registerOwner(label: string) {
  const address = `media-service.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

async function trackedStorage(options: { failPut?: boolean; failDelete?: () => boolean } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
  const base = createLocalStorage(root);
  const put = vi.fn(async (key: string, bytes: Uint8Array, contentType: string) => {
    if (options.failPut) throw new Error("storage_put_failed");
    return base.put(key, bytes, contentType);
  });
  const remove = vi.fn(async (key: string) => {
    if (options.failDelete?.()) throw new Error("storage_delete_failed");
    await base.delete!(key);
  });
  const storage: StorageDriver = { ...base, put, delete: remove };
  const exists = (key: string) => access(path.join(root, key)).then(() => true, () => false);
  return { storage, put, remove, exists };
}

const upload = { filename: "pixel.png", declaredType: "image/png", bytes: png };

async function jobsFor(workspaceId: string) {
  return prisma.mediaCleanupJob.findMany({ where: { workspaceId } });
}

describe("media upload with a persisted cleanup reservation", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("stores the asset, writes the audit log and leaves no cleanup job behind", async () => {
    const owner = await registerOwner("ok");
    const { storage, exists, remove } = await trackedStorage();
    const media = await createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload);

    expect(media.storageDriver).toBe("local");
    expect(await exists(media.storageKey)).toBe(true);
    expect(remove).not.toHaveBeenCalled();
    expect(await jobsFor(owner.workspaceId)).toEqual([]);
    expect(await prisma.auditLog.count({ where: { action: "UPLOAD_MEDIA", entityId: media.id } })).toBe(1);
  });

  it("never writes to storage when the cleanup reservation cannot be recorded", async () => {
    const owner = await registerOwner("reserve-fails");
    const { storage, put } = await trackedStorage();
    const db = faultyDb({ model: "mediaCleanupJob", method: "create", inTransaction: false });

    await expect(createMediaService(db, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload)).rejects.toThrow(
      "injected_mediaCleanupJob_create",
    );
    expect(put).not.toHaveBeenCalled();
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    expect(await jobsFor(owner.workspaceId)).toEqual([]);
  });

  it("closes the reservation when storage.put fails", async () => {
    const owner = await registerOwner("put-fails");
    const { storage } = await trackedStorage({ failPut: true });

    await expect(createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload)).rejects.toThrow(
      "storage_put_failed",
    );
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ status: "completed", storageDeleted: true, leaseOwner: null });
  });

  it.each([
    ["MediaAsset create", { model: "mediaAsset", method: "create", inTransaction: true } as DbFault],
    ["UPLOAD_MEDIA audit", { model: "auditLog", method: "create", inTransaction: true } as DbFault],
  ])("deletes the stored object when %s fails after put", async (_label, fault) => {
    const owner = await registerOwner("finalize-fails");
    const { storage, put, remove, exists } = await trackedStorage();

    await expect(
      createMediaService(faultyDb(fault), storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(`injected_${fault.model}_${fault.method}`);

    const key = put.mock.calls[0]![0];
    expect(remove).toHaveBeenCalledWith(key);
    expect(await exists(key)).toBe(false);
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { action: "UPLOAD_MEDIA", actorId: owner.userId } })).toBe(0);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ storageKey: key, status: "completed", storageDeleted: true });
  });

  it("keeps a pending job when compensation cannot delete, and the worker recovers it", async () => {
    const owner = await registerOwner("compensation-fails");
    let deleteFails = true;
    const { storage, put, exists } = await trackedStorage({ failDelete: () => deleteFails });
    const db = faultyDb({ model: "mediaAsset", method: "create", inTransaction: true });

    await expect(createMediaService(db, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload)).rejects.toThrow(
      "injected_mediaAsset_create",
    );
    const key = put.mock.calls[0]![0];
    expect(await exists(key)).toBe(true);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ storageKey: key, status: "pending", storageDeleted: false });
    expect(job!.lastError).toMatch(/storage_delete_failed/);
    expect(
      await prisma.auditLog.count({ where: { action: "MEDIA_COMPENSATION_PENDING", entityId: key } }),
    ).toBe(1);

    deleteFails = false;
    await prisma.mediaCleanupJob.update({ where: { id: job!.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    const summary = await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(summary).toMatchObject({ completed: 1, pending: 0 });
    expect(await exists(key)).toBe(false);
  });

  it("still deletes the object when recovery took the reservation over during a slow put", async () => {
    const heartbeatEnv = process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT;
    process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT = "0";
    const owner = await registerOwner("slow-put");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
    const base = createLocalStorage(root);
    const storage: StorageDriver = {
      ...base,
      put: async (key, bytes, contentType) => {
        await base.put(key, bytes, contentType);
        await prisma.mediaCleanupJob.updateMany({
          where: { workspaceId: owner.workspaceId, storageKey: key },
          data: { leaseUntil: new Date(Date.now() - 1_000) },
        });
        await expect(
          createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId),
        ).resolves.toMatchObject({ completed: 1 });
        return { key, driver: "local" as const };
      },
    };

    await expect(createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload)).rejects.toThrow(
      "media_upload_reservation_lost",
    );
    const jobs = await jobsFor(owner.workspaceId);
    const key = jobs[0]!.storageKey;
    expect(await access(path.join(root, key)).then(() => true, () => false)).toBe(false);
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    expect(jobs.every((job) => job.status === "completed" && job.storageDeleted)).toBe(true);
    if (heartbeatEnv === undefined) delete process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT;
    else process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT = heartbeatEnv;
  });

  it("re-enqueues orphan cleanup when put lands after the upload reservation was already recovered", async () => {
    const heartbeatEnv = process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT;
    process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT = "0";
    process.env.UPLOAD_RESERVATION_MS = "300";
    const owner = await registerOwner("late-put-reconcile");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-late-put-"));
    const base = createLocalStorage(root);
    const storage: StorageDriver = {
      ...base,
      put: async (key, bytes, contentType) => {
        await prisma.mediaCleanupJob.updateMany({
          where: { workspaceId: owner.workspaceId, storageKey: key },
          data: { leaseUntil: new Date(Date.now() - 1_000) },
        });
        await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
        await base.put(key, bytes, contentType);
        return { key, driver: "local" as const };
      },
    };

    await expect(createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload)).rejects.toThrow(
      "media_upload_reservation_lost",
    );
    const jobs = await jobsFor(owner.workspaceId);
    const key = jobs[0]!.storageKey;
    expect(await access(path.join(root, key)).then(() => true, () => false)).toBe(false);
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    expect(jobs.length).toBeGreaterThanOrEqual(1);
    expect(jobs.every((job) => job.status === "completed" && job.storageDeleted)).toBe(true);

    if (heartbeatEnv === undefined) delete process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT;
    else process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT = heartbeatEnv;
  });

  it("deletes the object at the adapter key when storage.put returns a different key", async () => {
    const owner = await registerOwner("put-key-mismatch");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
    const base = createLocalStorage(root);
    const actualKey = `${owner.workspaceId}/adapter-written`;
    const storage: StorageDriver = {
      ...base,
      put: async (_key, bytes, contentType) => {
        await base.put(actualKey, bytes, contentType);
        return { key: actualKey, driver: "local" as const };
      },
    };
    const exists = (key: string) => access(path.join(root, key)).then(() => true, () => false);

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(`storage_put_mismatch:local:${actualKey}`);

    expect(await exists(actualKey)).toBe(false);
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ storageKey: actualKey, status: "completed", storageDeleted: true });
    expect(
      await prisma.auditLog.count({
        where: { action: "MEDIA_COMPENSATION_PENDING", entityId: actualKey, actorId: owner.userId },
      }),
    ).toBe(0);
  });

  it("does not mark cleanup completed while the mismatched object still exists", async () => {
    const owner = await registerOwner("mismatch-delete-fails");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
    const base = createLocalStorage(root);
    const actualKey = `${owner.workspaceId}/adapter-stuck`;
    let deleteFails = true;
    const storage: StorageDriver = {
      ...base,
      put: async (_key, bytes, contentType) => {
        await base.put(actualKey, bytes, contentType);
        return { key: actualKey, driver: "local" as const };
      },
      delete: async (key) => {
        if (deleteFails && key === actualKey) throw new Error("storage_delete_failed");
        await base.delete!(key);
      },
    };
    const exists = () => access(path.join(root, actualKey)).then(() => true, () => false);

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(`storage_put_mismatch:local:${actualKey}`);
    expect(await exists()).toBe(true);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ storageKey: actualKey, status: "pending", storageDeleted: false });
    expect(job!.lastError).toMatch(/storage_delete_failed/);

    deleteFails = false;
    await prisma.mediaCleanupJob.update({ where: { id: job!.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(await exists()).toBe(false);
    expect(await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: job!.id } })).toMatchObject({
      status: "completed",
      storageDeleted: true,
    });
  });

  it("does not delete another MediaAsset when the adapter returns an in-use storage key", async () => {
    const owner = await registerOwner("mismatch-foreign-asset");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
    const base = createLocalStorage(root);
    const collidingKey = `${owner.workspaceId}/existing-library`;
    await base.put(collidingKey, png, "image/png");
    const existing = await prisma.mediaAsset.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: owner.projectId,
        uploadedById: owner.userId,
        originalName: "existing.png",
        mimeType: "image/png",
        sizeBytes: png.byteLength,
        storageKey: collidingKey,
        storageDriver: base.driver,
      },
    });
    const storage: StorageDriver = {
      ...base,
      put: async (_key, bytes, contentType) => {
        await base.put(collidingKey, bytes, contentType);
        return { key: collidingKey, driver: "local" as const };
      },
    };

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(`storage_put_mismatch:local:${collidingKey}`);

    expect(await access(path.join(root, collidingKey)).then(() => true, () => false)).toBe(true);
    expect(await prisma.mediaAsset.findUnique({ where: { id: existing.id } })).not.toBeNull();
    const jobs = await jobsFor(owner.workspaceId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "cancelled", storageDeleted: false, lastError: "storage_key_in_use" });
  });

  it("does not delete via configured storage when the adapter reports another driver with the same key", async () => {
    const owner = await registerOwner("driver-mismatch-same-key");
    const { storage, put, remove, exists } = await trackedStorage();
    storage.put = async (key, bytes, contentType) => {
      const result = await put(key, bytes, contentType);
      return { key: result.key, driver: "s3" as const };
    };

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(/^storage_put_mismatch:s3:/);

    const key = put.mock.calls[0]![0];
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(key)).toBe(true);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({
      storageKey: key,
      status: "cancelled",
      storageDeleted: false,
      storageDriver: "local",
    });
    expect(job!.lastError).toMatch(/upload_reported_driver_mismatch:reported=s3/);
    expect(
      await prisma.auditLog.count({
        where: {
          action: "MEDIA_COMPENSATION_PENDING",
          actorId: owner.userId,
          entityId: key,
        },
      }),
    ).toBe(1);
    const [audit] = await prisma.auditLog.findMany({
      where: { action: "MEDIA_COMPENSATION_PENDING", actorId: owner.userId, entityId: key },
    });
    expect(audit!.details).toMatch(/upload_unresolved_cleanup:driver_mismatch/);
    expect(job!.status).not.toBe("pending");
    expect(job!.leaseOwner).toBeNull();
  });

  it("never moves the reservation to pending on driver mismatch and worker recovery cannot delete", async () => {
    const owner = await registerOwner("driver-mismatch-no-pending");
    const { storage, put, remove, exists } = await trackedStorage();
    storage.put = async (key, bytes, contentType) => {
      const result = await put(key, bytes, contentType);
      await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
      return { key: result.key, driver: "s3" as const };
    };

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(/^storage_put_mismatch:s3:/);

    const key = put.mock.calls[0]![0];
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(key)).toBe(true);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ status: "cancelled", storageDeleted: false });
    await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(key)).toBe(true);
  });

  it("quarantines after cancel_failed once the competing lease expires", async () => {
    const owner = await registerOwner("driver-cancel-lost");
    const { storage, put, remove, exists } = await trackedStorage();
    storage.put = async (key, bytes, contentType) => {
      await put(key, bytes, contentType);
      const [job] = await prisma.mediaCleanupJob.findMany({
        where: { workspaceId: owner.workspaceId, storageKey: key },
      });
      const uploaderLease = job!.leaseOwner!;
      await prisma.mediaCleanupJob.update({
        where: { id: job!.id, leaseOwner: uploaderLease },
        data: {
          lastError: "upload_reported_driver_mismatch:reported=s3:key=tagged-before-steal:configured=local",
        },
      });
      await prisma.mediaCleanupJob.update({
        where: { id: job!.id },
        data: { leaseOwner: "competing-worker", leaseUntil: new Date(Date.now() + 60_000) },
      });
      return { key, driver: "s3" as const };
    };

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(/^storage_put_mismatch:s3:/);

    const key = put.mock.calls[0]![0];
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(key)).toBe(true);
    let [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ status: "processing", storageDeleted: false, leaseOwner: "competing-worker" });

    await prisma.mediaCleanupJob.update({
      where: { id: job!.id },
      data: { leaseUntil: new Date(Date.now() - 1_000) },
    });
    await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(remove).not.toHaveBeenCalled();
    [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ status: "manual_review", storageDeleted: false, leaseOwner: null });
    await createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId);
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(key)).toBe(true);
  });

  it("does not delete via configured storage when the adapter reports another driver and a different key", async () => {
    const owner = await registerOwner("driver-mismatch-diff-key");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
    const base = createLocalStorage(root);
    const actualKey = `${owner.workspaceId}/written-elsewhere`;
    const remove = vi.fn(async (key: string) => base.delete!(key));
    const storage: StorageDriver = {
      ...base,
      delete: remove,
      put: async (_key, bytes, contentType) => {
        await base.put(actualKey, bytes, contentType);
        return { key: actualKey, driver: "s3" as const };
      },
    };
    const exists = (key: string) => access(path.join(root, key)).then(() => true, () => false);

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(`storage_put_mismatch:s3:${actualKey}`);

    expect(remove).not.toHaveBeenCalled();
    expect(await exists(actualKey)).toBe(true);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job!.storageKey).not.toBe(actualKey);
    expect(job).toMatchObject({ status: "cancelled", storageDeleted: false });
    expect(job!.lastError).toMatch(/upload_reported_driver_mismatch/);
    expect(
      await prisma.auditLog.count({
        where: {
          action: "MEDIA_COMPENSATION_PENDING",
          actorId: owner.userId,
          details: { contains: "driver_mismatch" },
        },
      }),
    ).toBeGreaterThanOrEqual(1);
  });

  it("surfaces the upload mismatch error even when compensation cleanup enqueue fails", async () => {
    const owner = await registerOwner("mismatch-error-primary");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-service-"));
    const base = createLocalStorage(root);
    const outsiderKey = `other-workspace/${Math.random().toString(16).slice(2)}`;
    const storage: StorageDriver = {
      ...base,
      put: async (_key, bytes, contentType) => {
        await base.put(outsiderKey, bytes, contentType);
        return { key: outsiderKey, driver: "local" as const };
      },
    };

    await expect(
      createMediaService(prisma, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload),
    ).rejects.toThrow(`storage_put_mismatch:local:${outsiderKey}`);
    expect(await access(path.join(root, outsiderKey)).then(() => true, () => false)).toBe(true);
  });

  it("keeps the reservation recoverable when even releasing it fails", async () => {
    const owner = await registerOwner("release-fails");
    const { storage, put, exists } = await trackedStorage();
    const db = withDbFault(faultyDb({ model: "mediaAsset", method: "create", inTransaction: true }), {
      model: "mediaCleanupJob",
      method: "updateMany",
      inTransaction: false,
      when: (args) => args.data?.status === "pending",
    });

    await expect(createMediaService(db, storage).upload(owner.userId, owner.workspaceId, owner.projectId, upload)).rejects.toThrow(
      "injected_mediaAsset_create",
    );
    const key = put.mock.calls[0]![0];
    expect(await exists(key)).toBe(true);
    const [job] = await jobsFor(owner.workspaceId);
    expect(job).toMatchObject({ status: "processing", storageDeleted: false });
    expect(job!.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(
      await prisma.auditLog.count({ where: { action: "MEDIA_COMPENSATION_PENDING", entityId: key } }),
    ).toBe(1);

    await prisma.mediaCleanupJob.update({ where: { id: job!.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    await expect(createMediaService(prisma, storage).processPendingCleanup(owner.workspaceId)).resolves.toMatchObject({
      completed: 1,
    });
    expect(await exists(key)).toBe(false);
  });
});
