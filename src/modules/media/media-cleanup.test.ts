import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import {
  CLEANUP_MAX_ATTEMPTS,
  cleanupExternalDeleteLeaseMs,
  enqueueMediaCleanup,
  processMediaCleanup,
  processPendingMediaCleanupJobs,
  UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX,
} from "@/modules/media/media-cleanup";
import { S3_DELETE_REQUEST_TIMEOUT_MS } from "@/server/storage/s3-storage";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { StorageDriver } from "@/server/storage/types";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);
const posts = createPostService(prisma);

async function registerOwner(label: string) {
  const address = `media-cleanup.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

async function trackedStorage(options: { failDelete?: () => Error | undefined } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-cleanup-"));
  const base = createLocalStorage(root);
  const remove = vi.fn(async (key: string) => {
    const failure = options.failDelete?.();
    if (failure) throw failure;
    await base.delete!(key);
  });
  const storage: StorageDriver = { ...base, delete: remove };
  const exists = (key: string) => access(path.join(root, key)).then(() => true, () => false);
  return { storage, remove, exists };
}

async function storedAsset(storage: StorageDriver, owner: { userId: string; workspaceId: string; projectId: string }) {
  const key = `${owner.workspaceId}/${owner.projectId}/${Math.random().toString(16).slice(2)}`;
  await storage.put(key, Buffer.from("bytes"), "image/png");
  return prisma.mediaAsset.create({
    data: {
      workspaceId: owner.workspaceId,
      projectId: owner.projectId,
      uploadedById: owner.userId,
      originalName: "a.png",
      mimeType: "image/png",
      sizeBytes: 5,
      storageKey: key,
      storageDriver: storage.driver,
    },
  });
}

async function jobFor(asset: { id: string; workspaceId: string; storageKey: string; storageDriver: string }) {
  return enqueueMediaCleanup(prisma, {
    workspaceId: asset.workspaceId,
    mediaAssetId: asset.id,
    storageKey: asset.storageKey,
    storageDriver: asset.storageDriver,
  });
}

const job = (id: string) => prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id } });

describe("persisted media cleanup", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("deletes an unused asset: row, object and a completed job with storageDeleted", async () => {
    const owner = await registerOwner("ok");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);

    await expect(processMediaCleanup(prisma, storage, created.id, "worker")).resolves.toEqual({ state: "completed" });

    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(asset.storageKey);
    expect(await exists(asset.storageKey)).toBe(false);
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toBeNull();
    expect(await job(created.id)).toMatchObject({
      status: "completed",
      storageDeleted: true,
      attempts: 1,
      leaseOwner: null,
      leaseUntil: null,
      lastError: null,
    });
  });

  it("returns cancelled (not completed) when a post uses the media and keeps the file", async () => {
    const owner = await registerOwner("used");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const post = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Пост с фото");
    await posts.saveDraft(owner.userId, owner.workspaceId, post.id, {
      title: "Пост с фото",
      body: "Текст",
      platforms: ["telegram"],
      mediaIds: [asset.id],
    });
    const created = await jobFor(asset);

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "cancelled",
      reason: "media_in_use",
    });

    expect(remove).not.toHaveBeenCalled();
    expect(await exists(asset.storageKey)).toBe(true);
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).not.toBeNull();
    expect(await job(created.id)).toMatchObject({ status: "cancelled", storageDeleted: false, leaseOwner: null });
  });

  it("still deletes the object when the MediaAsset row is already gone", async () => {
    const owner = await registerOwner("no-asset");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaAsset.delete({ where: { id: asset.id } });

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({ state: "completed" });
    expect(remove).toHaveBeenCalledWith(asset.storageKey);
    expect(await exists(asset.storageKey)).toBe(false);
    expect(await job(created.id)).toMatchObject({ status: "completed", storageDeleted: true });
  });

  it("reports not_found for a missing job and never touches storage", async () => {
    const { storage, remove } = await trackedStorage();
    await expect(processMediaCleanup(prisma, storage, "missing-cleanup-job")).resolves.toEqual({ state: "not_found" });
    expect(remove).not.toHaveBeenCalled();
  });

  it("is idempotent: a finished job reports already_done and is not deleted twice", async () => {
    const owner = await registerOwner("repeat");
    const { storage, remove } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({ state: "completed" });
    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "already_done",
      status: "completed",
    });
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await job(created.id)).attempts).toBe(1);
  });

  it("lets only one of two parallel workers process a job", async () => {
    const owner = await registerOwner("parallel");
    const { storage, remove } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);

    const results = await Promise.all([
      processMediaCleanup(prisma, storage, created.id, "worker-a"),
      processMediaCleanup(prisma, storage, created.id, "worker-b"),
    ]);

    expect(results.filter((result) => result.state === "completed")).toHaveLength(1);
    expect(results.map((result) => result.state)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^(busy|already_done)$/)]),
    );
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await job(created.id)).toMatchObject({ status: "completed", attempts: 1 });
  });

  it("extends the lease before a slow external delete so another worker cannot reclaim the job", async () => {
    const owner = await registerOwner("slow-delete");
    const { storage, remove } = await trackedStorage();
    const s3Storage: StorageDriver = { ...storage, driver: "s3" };
    const asset = await storedAsset(s3Storage, owner);
    const created = await jobFor(asset);

    let releaseDelete!: () => void;
    const deleteBlocked = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    s3Storage.delete = vi.fn(async () => {
      await deleteBlocked;
    });

    const run = processMediaCleanup(prisma, s3Storage, created.id, "worker-slow");
    await vi.waitFor(() => expect(s3Storage.delete).toHaveBeenCalled());
    expect(cleanupExternalDeleteLeaseMs(s3Storage)).toBe(S3_DELETE_REQUEST_TIMEOUT_MS + 5_000);
    const mid = await job(created.id);
    expect(mid.leaseUntil!.getTime()).toBeGreaterThan(Date.now() + 50_000);
    await expect(processMediaCleanup(prisma, s3Storage, created.id, "worker-b")).resolves.toEqual({ state: "busy" });
    releaseDelete();
    await expect(run).resolves.toEqual({ state: "completed" });
    expect(remove).not.toHaveBeenCalled();
    expect(s3Storage.delete).toHaveBeenCalledTimes(1);
  });

  it("never reclaims manual_review jobs and skips them during pending sweeps", async () => {
    const owner = await registerOwner("manual-review");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaCleanupJob.update({
      where: { id: created.id },
      data: {
        status: "manual_review",
        leaseOwner: null,
        leaseUntil: null,
        processingAt: null,
        storageDeleted: false,
        lastError: "upload_reported_driver_mismatch:test",
      },
    });

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "already_done",
      status: "manual_review",
    });
    expect(remove).not.toHaveBeenCalled();
    const summary = await processPendingMediaCleanupJobs(prisma, storage, owner.workspaceId);
    expect(summary).toMatchObject({ completed: 0, cancelled: 0, pending: 0, skipped: 0 });
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(asset.storageKey)).toBe(true);
  });

  it("blocks direct claim of an expired processing job tagged with upload driver mismatch", async () => {
    const owner = await registerOwner("driver-mismatch-direct");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaCleanupJob.update({
      where: { id: created.id },
      data: {
        status: "processing",
        leaseOwner: "stale-uploader",
        leaseUntil: new Date(Date.now() - 1_000),
        lastError: `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:direct-call`,
        storageDeleted: false,
      },
    });

    await expect(processMediaCleanup(prisma, storage, created.id, "direct-worker")).resolves.toEqual({
      state: "already_done",
      status: "manual_review",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await job(created.id)).toMatchObject({ status: "manual_review", storageDeleted: false, leaseOwner: null });
    expect(await exists(asset.storageKey)).toBe(true);
  });

  it("does not let concurrent direct cleanup and recovery batch reclaim a tagged job", async () => {
    const owner = await registerOwner("driver-mismatch-race");
    const { storage, remove } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaCleanupJob.update({
      where: { id: created.id },
      data: {
        status: "processing",
        leaseOwner: "stale-uploader",
        leaseUntil: new Date(Date.now() - 1_000),
        lastError: `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:race`,
        storageDeleted: false,
      },
    });

    await Promise.all([
      processMediaCleanup(prisma, storage, created.id, "worker-a"),
      processPendingMediaCleanupJobs(prisma, storage, owner.workspaceId),
    ]);
    expect(remove).not.toHaveBeenCalled();
    expect(await job(created.id)).toMatchObject({ status: "manual_review", storageDeleted: false });
    await processPendingMediaCleanupJobs(prisma, storage, owner.workspaceId);
    expect(remove).not.toHaveBeenCalled();
  });

  it("quarantines expired driver-mismatch processing jobs before recovery reclaim", async () => {
    const owner = await registerOwner("driver-mismatch-sweep");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaCleanupJob.update({
      where: { id: created.id },
      data: {
        status: "processing",
        leaseOwner: "competing-worker",
        leaseUntil: new Date(Date.now() - 1_000),
        lastError: "upload_reported_driver_mismatch:stale-reservation",
        storageDeleted: false,
      },
    });

    const summary = await processPendingMediaCleanupJobs(prisma, storage, owner.workspaceId);
    expect(summary).toMatchObject({ completed: 0, cancelled: 0, pending: 0, skipped: 0 });
    expect(remove).not.toHaveBeenCalled();
    expect(await job(created.id)).toMatchObject({ status: "manual_review", storageDeleted: false, leaseOwner: null });
    expect(await exists(asset.storageKey)).toBe(true);
  });

  it("does not steal a live lease but recovers an expired one", async () => {
    const owner = await registerOwner("lease");
    const { storage, remove } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaCleanupJob.update({
      where: { id: created.id },
      data: { status: "processing", leaseOwner: "crashed-worker", leaseUntil: new Date(Date.now() + 60_000), attempts: 1 },
    });

    await expect(processMediaCleanup(prisma, storage, created.id, "worker-b")).resolves.toEqual({ state: "busy" });
    expect(remove).not.toHaveBeenCalled();
    expect(await job(created.id)).toMatchObject({ leaseOwner: "crashed-worker" });

    await prisma.mediaCleanupJob.update({ where: { id: created.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    await expect(processMediaCleanup(prisma, storage, created.id, "worker-b")).resolves.toEqual({ state: "completed" });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await job(created.id)).toMatchObject({ status: "completed", attempts: 2, leaseOwner: null });
  });

  it("cannot be completed by a worker whose lease was taken over", async () => {
    const owner = await registerOwner("lease-lost");
    const { storage } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    // Simulates worker-a stalling past its lease while worker-b recovers the job.
    const takeover = vi.fn(async () => {
      await prisma.mediaCleanupJob.update({ where: { id: created.id }, data: { leaseOwner: "worker-b" } });
    });
    storage.delete = takeover;

    await expect(processMediaCleanup(prisma, storage, created.id, "worker-a")).resolves.toEqual({ state: "lease_lost" });
    expect(takeover).toHaveBeenCalledTimes(1);
    expect(await job(created.id)).toMatchObject({ status: "processing", leaseOwner: "worker-b", storageDeleted: false });
  });

  it("stays pending with storageDeleted=false when storage.delete fails, then recovers", async () => {
    const owner = await registerOwner("delete-fails");
    let failing = true;
    const { storage, remove, exists } = await trackedStorage({
      failDelete: () => (failing ? new Error("s3_unavailable") : undefined),
    });
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);

    const first = await processMediaCleanup(prisma, storage, created.id);
    expect(first).toMatchObject({ state: "pending", reason: "storage_delete_failed" });
    expect(await exists(asset.storageKey)).toBe(true);
    const afterFailure = await job(created.id);
    expect(afterFailure).toMatchObject({ status: "pending", storageDeleted: false, leaseOwner: null, attempts: 1 });
    expect(afterFailure.lastError).toMatch(/storage_delete_failed:s3_unavailable/);
    expect(afterFailure.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
    // The row is gone before the external delete, so nothing can attach the object meanwhile.
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toBeNull();

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({ state: "deferred" });

    failing = false;
    await prisma.mediaCleanupJob.update({ where: { id: created.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({ state: "completed" });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await exists(asset.storageKey)).toBe(false);
    expect(await job(created.id)).toMatchObject({ status: "completed", storageDeleted: true, attempts: 2, lastError: null });
  });

  it("keeps the job pending when the DB write after a successful delete fails", async () => {
    const owner = await registerOwner("db-after-delete");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);

    const failPrisma = prisma.$extends({
      query: {
        mediaCleanupJob: {
          async updateMany({ args, query }) {
            if (
              args.data &&
              typeof args.data === "object" &&
              "status" in args.data &&
              args.data.status === "completed"
            ) {
              throw new Error("db_connection_lost");
            }
            return query(args);
          },
        },
      },
    }) as typeof prisma;

    const result = await processMediaCleanup(failPrisma, storage, created.id);
    expect(result).toMatchObject({ state: "pending", reason: "completion_failed" });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await exists(asset.storageKey)).toBe(false);
    expect(await job(created.id)).toMatchObject({ status: "pending", storageDeleted: false });

    await prisma.mediaCleanupJob.update({ where: { id: created.id }, data: { leaseUntil: new Date(Date.now() - 1_000) } });
    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({ state: "completed" });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(await job(created.id)).toMatchObject({ status: "completed", storageDeleted: true });
  });

  it("refuses to clean up through a different storage driver than the job was written for", async () => {
    const owner = await registerOwner("driver");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    await prisma.mediaAsset.update({ where: { id: asset.id }, data: { storageDriver: "s3" } });
    const created = await enqueueMediaCleanup(prisma, {
      workspaceId: owner.workspaceId,
      mediaAssetId: asset.id,
      storageKey: asset.storageKey,
      storageDriver: "s3",
    });

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "cancelled",
      reason: "storage_driver_mismatch",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(asset.storageKey)).toBe(true);
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).not.toBeNull();
    expect(await job(created.id)).toMatchObject({ status: "cancelled", storageDeleted: false });
    expect((await job(created.id)).lastError).toMatch(/storage_driver_mismatch/);
  });

  it("does not report success when the storage cannot delete at all", async () => {
    const owner = await registerOwner("no-delete");
    const { storage, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    delete storage.delete;

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "cancelled",
      reason: "storage_delete_unavailable",
    });
    expect(await exists(asset.storageKey)).toBe(true);
    expect(await job(created.id)).toMatchObject({ status: "cancelled", storageDeleted: false });
  });

  it("never deletes an object that another MediaAsset owns", async () => {
    const owner = await registerOwner("key-owner");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await enqueueMediaCleanup(prisma, {
      workspaceId: owner.workspaceId,
      storageKey: asset.storageKey,
      storageDriver: storage.driver,
    });

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "cancelled",
      reason: "storage_key_in_use",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(asset.storageKey)).toBe(true);
  });

  it("cancels instead of deleting when the job's asset no longer matches its key", async () => {
    const owner = await registerOwner("mismatch");
    const { storage, remove, exists } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await enqueueMediaCleanup(prisma, {
      workspaceId: owner.workspaceId,
      mediaAssetId: asset.id,
      storageKey: `${owner.workspaceId}/someone-else`,
      storageDriver: storage.driver,
    });

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "cancelled",
      reason: "media_asset_mismatch",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await exists(asset.storageKey)).toBe(true);
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).not.toBeNull();
    expect(await job(created.id)).toMatchObject({ status: "cancelled", storageDeleted: false });
  });

  it("cancels permanently after exceeding the maximum attempt budget", async () => {
    const owner = await registerOwner("max-attempts");
    const { storage, remove } = await trackedStorage();
    const asset = await storedAsset(storage, owner);
    const created = await jobFor(asset);
    await prisma.mediaCleanupJob.update({
      where: { id: created.id },
      data: { attempts: CLEANUP_MAX_ATTEMPTS },
    });

    await expect(processMediaCleanup(prisma, storage, created.id)).resolves.toEqual({
      state: "cancelled",
      reason: "max_attempts_exceeded",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await job(created.id)).toMatchObject({ status: "cancelled", storageDeleted: false });
  });

  it("recovery processes due jobs only and reports every outcome", async () => {
    const owner = await registerOwner("recovery");
    const { storage, exists } = await trackedStorage();
    const free = await storedAsset(storage, owner);
    const expired = await storedAsset(storage, owner);
    const later = await storedAsset(storage, owner);
    const used = await storedAsset(storage, owner);
    const post = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Использует фото");
    await posts.saveDraft(owner.userId, owner.workspaceId, post.id, {
      title: "Использует фото",
      body: "Текст",
      platforms: ["telegram"],
      mediaIds: [used.id],
    });

    await jobFor(free);
    const expiredJob = await jobFor(expired);
    await prisma.mediaCleanupJob.update({
      where: { id: expiredJob.id },
      data: { status: "processing", leaseOwner: "crashed", leaseUntil: new Date(Date.now() - 1_000) },
    });
    const laterJob = await jobFor(later);
    await prisma.mediaCleanupJob.update({ where: { id: laterJob.id }, data: { leaseUntil: new Date(Date.now() + 60_000) } });
    await jobFor(used);

    const summary = await processPendingMediaCleanupJobs(prisma, storage, owner.workspaceId);
    expect(summary).toMatchObject({ completed: 2, cancelled: 1, pending: 0, skipped: 0 });
    expect(await exists(free.storageKey)).toBe(false);
    expect(await exists(expired.storageKey)).toBe(false);
    expect(await exists(later.storageKey)).toBe(true);
    expect(await exists(used.storageKey)).toBe(true);
    expect(await job(laterJob.id)).toMatchObject({ status: "pending" });
  });
});
