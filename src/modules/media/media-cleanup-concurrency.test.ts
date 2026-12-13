import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import {
  enqueueOrphanObjectCleanup,
  isMediaCleanupJobCoordinationLockAvailable,
  processMediaCleanup,
  tagUploadDriverMismatchOnReservation,
  UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX,
} from "@/modules/media/media-cleanup";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { StorageDriver } from "@/server/storage/types";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const auth = createAuthService(prisma, "http://localhost:3000");
const prismaB = new PrismaClient();

async function registerOwner(label: string) {
  const address = `cleanup-conc.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  return { userId: user.id, workspaceId: user.memberships[0]!.workspaceId };
}

describe("media cleanup concurrency (PostgreSQL)", () => {
  beforeAll(async () => {
    await prisma.$connect();
    await prismaB.$connect();
  });

  afterAll(async () => {
    await prismaB.$disconnect();
    await prisma.$disconnect();
  });

  it("enqueueOrphanObjectCleanup creates at most one active job per storageKey under concurrency", async () => {
    const owner = await registerOwner("orphan-enqueue");
    const storageKey = `${owner.workspaceId}/concurrent-orphan`;
    const input = { workspaceId: owner.workspaceId, storageKey, storageDriver: "local" };

    const jobs = await Promise.all([
      enqueueOrphanObjectCleanup(prisma, input),
      enqueueOrphanObjectCleanup(prismaB, input),
      enqueueOrphanObjectCleanup(prisma, input),
      enqueueOrphanObjectCleanup(prismaB, input),
      enqueueOrphanObjectCleanup(prisma, input),
    ]);
    const uniqueIds = new Set(jobs.map((job) => job.id));
    expect(uniqueIds.size).toBe(1);

    const active = await prisma.mediaCleanupJob.findMany({
      where: {
        workspaceId: owner.workspaceId,
        storageKey,
        status: { in: ["pending", "processing"] },
      },
    });
    expect(active).toHaveLength(1);
  });

  it("allows the same storage key in different workspaces (separate orphan jobs)", async () => {
    const ownerA = await registerOwner("ws-a");
    const ownerB = await registerOwner("ws-b");
    const relativeKey = "shared-relative-key";
    const keyA = `${ownerA.workspaceId}/${relativeKey}`;
    const keyB = `${ownerB.workspaceId}/${relativeKey}`;

    const jobA = await enqueueOrphanObjectCleanup(prisma, {
      workspaceId: ownerA.workspaceId,
      storageKey: keyA,
      storageDriver: "local",
    });
    const jobB = await enqueueOrphanObjectCleanup(prismaB, {
      workspaceId: ownerB.workspaceId,
      storageKey: keyB,
      storageDriver: "local",
    });
    expect(jobA.id).not.toBe(jobB.id);
  });

  it("releases per-job session coordination lock after external delete (A8)", async () => {
    const owner = await registerOwner("lock-release");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-lock-release-"));
    const storage = createLocalStorage(root);
    const key = `${owner.workspaceId}/lock-object`;
    await storage.put(key, new Uint8Array([1]), "application/octet-stream");

    const created = await prisma.mediaCleanupJob.create({
      data: {
        workspaceId: owner.workspaceId,
        storageKey: key,
        storageDriver: "local",
        status: "pending",
        storageDeleted: false,
        attempts: 0,
      },
    });

    await expect(processMediaCleanup(prisma, storage, created.id, "worker-lock")).resolves.toMatchObject({
      state: "completed",
    });
    expect(await isMediaCleanupJobCoordinationLockAvailable(prismaB, created.id)).toBe(true);
  });

  it("serializes mismatch tag with in-flight storage.delete on another connection (A4)", async () => {
    const owner = await registerOwner("tag-vs-delete");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-conc-tag-"));
    const base = createLocalStorage(root);
    const key = `${owner.workspaceId}/fence-object`;
    await base.put(key, new Uint8Array([7]), "application/octet-stream");

    let releaseDelete!: () => void;
    let deleteEntered!: () => void;
    const deleteEnteredPromise = new Promise<void>((resolve) => {
      deleteEntered = resolve;
    });
    const remove = vi.fn(async (deleteKey: string) => {
      deleteEntered();
      await new Promise<void>((resolve) => {
        releaseDelete = resolve;
      });
      return base.delete!(deleteKey);
    });
    const storage: StorageDriver = { ...base, delete: remove };

    const created = await prisma.mediaCleanupJob.create({
      data: {
        workspaceId: owner.workspaceId,
        storageKey: key,
        storageDriver: "local",
        status: "pending",
        storageDeleted: false,
        attempts: 0,
      },
    });

    const workerPromise = processMediaCleanup(prisma, storage, created.id, "worker-conc");
    await deleteEnteredPromise;

    let tagFinished = false;
    const tagPromise = tagUploadDriverMismatchOnReservation(
      prismaB,
      created.id,
      `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:during-delete`,
    ).then(() => {
      tagFinished = true;
    });

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(tagFinished).toBe(false);
    expect(remove).toHaveBeenCalledTimes(1);

    releaseDelete();
    await workerPromise;
    await tagPromise;
    expect(tagFinished).toBe(true);

    const row = await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.status).toBe("completed");
    expect(row.storageDeleted).toBe(true);
  });

  it("mismatch tag before delete prevents storage.delete (A2)", async () => {
    const owner = await registerOwner("tag-first");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-tag-first-"));
    const base = createLocalStorage(root);
    const key = `${owner.workspaceId}/tag-first`;
    await base.put(key, new Uint8Array([2]), "application/octet-stream");
    const remove = vi.fn(async (k: string) => base.delete!(k));
    const storage: StorageDriver = { ...base, delete: remove };

    const created = await prisma.mediaCleanupJob.create({
      data: {
        workspaceId: owner.workspaceId,
        storageKey: key,
        storageDriver: "local",
        status: "processing",
        leaseOwner: "worker-x",
        processingAt: new Date(),
        leaseUntil: new Date(Date.now() + 60_000),
        storageDeleted: false,
        attempts: 1,
      },
    });

    await tagUploadDriverMismatchOnReservation(
      prismaB,
      created.id,
      `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:before-delete`,
    );

    const result = await processMediaCleanup(prisma, storage, created.id, "worker-x");
    expect(["cancelled", "already_done", "lease_lost", "busy", "deferred"]).toContain(result.state);
    expect(remove).not.toHaveBeenCalled();
    expect(await base.get(key)).toBeDefined();
  });
});