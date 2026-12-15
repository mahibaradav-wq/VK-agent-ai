import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import {
  UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX,
  authorizeExternalStorageDelete,
  processMediaCleanup,
  tagUploadDriverMismatchOnReservation,
} from "@/modules/media/media-cleanup";
import { createLocalStorage } from "@/server/storage/local-storage";
import { prisma } from "@/server/db/prisma";
import type { StorageDriver } from "@/server/storage/types";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const auth = createAuthService(prisma, "http://localhost:3000");

async function registerOwner(label: string) {
  const address = `delete-gate.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  return { userId: user.id, workspaceId: user.memberships[0]!.workspaceId };
}

describe("media cleanup external delete gate (PostgreSQL)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("does not call storage.delete when upload driver mismatch is tagged before the delete phase", async () => {
    const owner = await registerOwner("tagged-under-lease");
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-delete-gate-"));
    const base = createLocalStorage(root);
    const remove = vi.fn(async (key: string) => base.delete!(key));
    const storage: StorageDriver = { ...base, delete: remove };

    const created = await prisma.mediaCleanupJob.create({
      data: {
        workspaceId: owner.workspaceId,
        storageKey: `${owner.workspaceId}/orphan`,
        storageDriver: "local",
        status: "processing",
        leaseOwner: "stale-worker",
        processingAt: new Date(),
        leaseUntil: new Date(Date.now() - 1_000),
        storageDeleted: false,
        attempts: 1,
        lastError: `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:reported=s3:key=${owner.workspaceId}/orphan:configured=local`,
      },
    });

    await expect(processMediaCleanup(prisma, storage, created.id, "worker-a")).resolves.toMatchObject({
      state: "already_done",
      status: "manual_review",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: created.id } })).toMatchObject({
      status: "manual_review",
      storageDeleted: false,
      leaseOwner: null,
    });
  });

  it("blocks delete authorization after mismatch tag even if the worker still holds the lease", async () => {
    const owner = await registerOwner("authorize-block");
    const job = await prisma.mediaCleanupJob.create({
      data: {
        workspaceId: owner.workspaceId,
        storageKey: `${owner.workspaceId}/blocked`,
        storageDriver: "local",
        status: "processing",
        leaseOwner: "worker-b",
        processingAt: new Date(),
        leaseUntil: new Date(Date.now() + 60_000),
        storageDeleted: false,
        attempts: 1,
        lastError: `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:between-phases`,
      },
    });
    await expect(authorizeExternalStorageDelete(prisma, job.id, "worker-b", "local", job.deleteFence)).resolves.toBe(
      false,
    );
  });

  it("requires matching deleteFence to authorize external delete", async () => {
    const owner = await registerOwner("double-authorize");
    const job = await prisma.mediaCleanupJob.create({
      data: {
        workspaceId: owner.workspaceId,
        storageKey: `${owner.workspaceId}/double`,
        storageDriver: "local",
        status: "processing",
        leaseOwner: "worker-c",
        processingAt: new Date(),
        leaseUntil: new Date(Date.now() + 60_000),
        storageDeleted: false,
        attempts: 1,
      },
    });

    const fresh = await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: job.id } });
    await expect(
      authorizeExternalStorageDelete(prisma, job.id, "worker-c", "local", fresh.deleteFence),
    ).resolves.toBe(true);
    await tagUploadDriverMismatchOnReservation(
      prisma,
      job.id,
      `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:tagged-after-fence`,
    );
    const bumped = await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: job.id } });
    await expect(
      authorizeExternalStorageDelete(prisma, job.id, "worker-c", "local", fresh.deleteFence),
    ).resolves.toBe(false);
    await expect(
      authorizeExternalStorageDelete(prisma, job.id, "worker-c", "local", bumped.deleteFence),
    ).resolves.toBe(false);
  });
});