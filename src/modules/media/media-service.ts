import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";

import {
  AccessError,
  assertActiveProject,
  assertProjectResource,
} from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { validateMediaFile } from "@/modules/media/file-validation";
import type { StorageDriver } from "@/server/storage/types";
import {
  enqueueMediaCleanup,
  MEDIA_CLEANUP_STATUS,
  processMediaCleanup,
  processPendingMediaCleanupJobs,
  reconcileLateUploadObject,
  lockMediaAssetsForMutation,
  releaseMediaCleanup,
  reserveMediaCleanup,
  resolveDriverMismatchUploadReservation,
  startUploadReservationLeaseHeartbeat,
  configuredUploadReservationHeartbeatMs,
  configuredUploadReservationLeaseMs,
} from "@/modules/media/media-cleanup";

function storageKeyBelongsToWorkspace(workspaceId: string, storageKey: string) {
  return storageKey === workspaceId || storageKey.startsWith(`${workspaceId}/`);
}

async function alignUploadCleanupStorageKey(
  db: PrismaClient,
  jobId: string,
  expectedKey: string,
  objectKey: string,
  workspaceId: string,
  leaseOwner?: string,
) {
  if (expectedKey === objectKey || !storageKeyBelongsToWorkspace(workspaceId, objectKey)) {
    return false;
  }
  const where: Prisma.MediaCleanupJobWhereInput = {
    id: jobId,
    storageKey: expectedKey,
    ...(leaseOwner
      ? { leaseOwner, status: MEDIA_CLEANUP_STATUS.processing }
      : {}),
  };
  const updated = await db.mediaCleanupJob.updateMany({
    where,
    data: { storageKey: objectKey },
  });
  return updated.count === 1;
}

export function createMediaService(db: PrismaClient, storage: StorageDriver) {
  const access = createAccessService(db);

  async function requireProject(workspaceId: string, projectId: string) {
    const project = await db.project.findUnique({ where: { id: projectId } });
    assertActiveProject(workspaceId, project);
    return project;
  }

  return {
    async processPendingCleanup(workspaceId?: string) {
      return processPendingMediaCleanupJobs(db, storage, workspaceId);
    },

    storageStatus() {
      return {
        ready: storage.ready,
        driver: storage.driver,
        setupMessage: storage.setupMessage,
      };
    },

    async list(userId: string, workspaceId: string, projectId: string) {
      await access.requirePermission(userId, workspaceId, "media.view");
      await requireProject(workspaceId, projectId);
      return db.mediaAsset.findMany({
        where: { workspaceId, projectId },
        orderBy: { createdAt: "desc" },
      });
    },

    async get(userId: string, workspaceId: string, projectId: string, mediaId: string) {
      await access.requirePermission(userId, workspaceId, "media.view");
      await requireProject(workspaceId, projectId);
      const media = await db.mediaAsset.findUnique({ where: { id: mediaId } });
      assertProjectResource(workspaceId, projectId, media, "Медиафайл");
      return media;
    },

    async readFile(userId: string, workspaceId: string, projectId: string, mediaId: string) {
      const media = await this.get(userId, workspaceId, projectId, mediaId);
      const bytes = await storage.get(media.storageKey);
      return { media, bytes };
    },

    async upload(
      userId: string,
      workspaceId: string,
      projectId: string,
      input: { filename: string; declaredType?: string; bytes: Uint8Array },
    ) {
      await access.requirePermission(userId, workspaceId, "media.upload");
      await requireProject(workspaceId, projectId);

      if (!storage.ready) {
        throw new AccessError(400, storage.setupMessage ?? "Хранилище не настроено.");
      }

      const validated = validateMediaFile(input);
      const key = `${workspaceId}/${projectId}/${randomUUID()}`;
      const leaseOwner = randomUUID();
      const reservation = await reserveMediaCleanup(db, {
        workspaceId,
        storageKey: key,
        storageDriver: storage.driver,
        leaseOwner,
      });

      let objectKey = key;
      let reportedStorageDriver: string | undefined;
      const uploadLeaseMs = configuredUploadReservationLeaseMs();
      const heartbeat = startUploadReservationLeaseHeartbeat(db, reservation.id, leaseOwner, {
        intervalMs: configuredUploadReservationHeartbeatMs(uploadLeaseMs),
        leaseMs: uploadLeaseMs,
      });
      try {
        const stored = await storage.put(key, input.bytes, validated.mimeType);
        objectKey = stored.key;
        reportedStorageDriver = stored.driver;
        const reportedDriverMismatch = stored.driver !== storage.driver;
        const reportedKeyMismatch = stored.key !== key;
        if (reportedKeyMismatch || reportedDriverMismatch) {
          const mismatchError = new Error(`storage_put_mismatch:${stored.driver}:${stored.key}`);
          if (reportedDriverMismatch) {
            const unresolvedReason = `upload_reported_driver_mismatch:reported=${reportedStorageDriver}:key=${objectKey}:configured=${storage.driver}`;
            const outcome = await resolveDriverMismatchUploadReservation(
              db,
              reservation.id,
              leaseOwner,
              unresolvedReason,
            );
            const auditDetails =
              outcome === "cancelled"
                ? `upload_unresolved_cleanup:driver_mismatch:job:${reservation.id}:${unresolvedReason}`
                : outcome === "quarantined"
                  ? `upload_unresolved_cleanup:driver_mismatch:quarantined:job:${reservation.id}:${unresolvedReason}`
                  : `upload_unresolved_cleanup:driver_mismatch:cancel_failed:manual_review_required:job:${reservation.id}:${unresolvedReason}`;
            await db.auditLog
              .create({
                data: {
                  action: "MEDIA_COMPENSATION_PENDING",
                  entityType: "media",
                  entityId: objectKey,
                  actorId: userId,
                  details: auditDetails,
                },
              })
              .catch(() => undefined);
            throw mismatchError;
          }
          if (reportedKeyMismatch) {
            await alignUploadCleanupStorageKey(db, reservation.id, key, objectKey, workspaceId, leaseOwner);
          }
          throw mismatchError;
        }

        const afterPutLease = await heartbeat.stop();
        const reservationAfterPut = await db.mediaCleanupJob.findUnique({
          where: { id: reservation.id },
          select: { status: true, leaseOwner: true },
        });
        const uploadStillOwnsReservation =
          reservationAfterPut?.status === MEDIA_CLEANUP_STATUS.processing &&
          reservationAfterPut.leaseOwner === leaseOwner;
        if (!afterPutLease.leaseHeld || !uploadStillOwnsReservation) {
          if (objectKey !== key) {
            await alignUploadCleanupStorageKey(db, reservation.id, key, objectKey, workspaceId);
          }
          const reconciliation = await reconcileLateUploadObject(db, {
            workspaceId,
            reservationJobId: reservation.id,
            uploadLeaseOwner: leaseOwner,
            expectedReservationKey: key,
            objectKey,
            reportedDriver: stored.driver,
            configuredDriver: storage.driver,
          });
          if (reconciliation.kind === "enqueued") {
            await processMediaCleanup(db, storage, reconciliation.jobId);
          }
          throw new Error("media_upload_reservation_lost");
        }

        return await db.$transaction(async (tx) => {
          const released = await tx.mediaCleanupJob.deleteMany({
            where: { id: reservation.id, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
          });
          if (released.count !== 1) {
            throw new Error("media_upload_reservation_lost");
          }
          const media = await tx.mediaAsset.create({
            data: {
              workspaceId,
              projectId,
              uploadedById: userId,
              originalName: input.filename.trim() || "file",
              mimeType: validated.mimeType,
              sizeBytes: validated.sizeBytes,
              storageKey: key,
              storageDriver: storage.driver,
            },
          });
          await tx.auditLog.create({
            data: {
              action: "UPLOAD_MEDIA",
              entityType: "media",
              entityId: media.id,
              actorId: userId,
              details: `${validated.mimeType}:${validated.sizeBytes}`,
            },
          });
          return media;
        });
      } catch (error) {
        const afterStopLease = await heartbeat.stop();

        const driverMismatchResolved =
          reportedStorageDriver !== undefined &&
          reportedStorageDriver !== storage.driver &&
          error instanceof Error &&
          error.message.startsWith("storage_put_mismatch:");

        if (driverMismatchResolved) {
          throw error;
        }

        if (error instanceof Error && error.message === "media_upload_reservation_lost") {
          throw error;
        }

        if (!afterStopLease.leaseHeld) {
          throw new Error("media_upload_reservation_lost");
        }

        await releaseMediaCleanup(db, reservation.id, leaseOwner, error).catch(() => false);

        if (objectKey !== key) {
          await alignUploadCleanupStorageKey(db, reservation.id, key, objectKey, workspaceId);
        }
        let cleanupJobId = reservation.id;
        let cleanup = await processMediaCleanup(db, storage, cleanupJobId);
        if (cleanup.state === "already_done" || cleanup.state === "not_found") {
          // Recovery closed the reservation while put was still running, so the object may have
          // landed after that delete. A row that owns the key makes this job cancel, not delete.
          const retry = await enqueueMediaCleanup(db, {
            workspaceId,
            storageKey: objectKey,
            storageDriver: storage.driver,
          }).catch(() => null);
          if (retry) {
            cleanupJobId = retry.id;
            cleanup = await processMediaCleanup(db, storage, retry.id);
          }
        }
        if (cleanup.state !== "completed") {
          await db.auditLog.create({
            data: {
              action: "MEDIA_COMPENSATION_PENDING",
              entityType: "media",
              entityId: objectKey,
              actorId: userId,
              details: `upload_failed:job:${cleanupJobId}:${objectKey}:${cleanup.state}`,
            },
          }).catch(() => undefined);
        }
        throw error;
      } finally {
        await heartbeat.stop();
      }
    },

    /** Resolve media by id for streaming after the caller project is known. */
    async assertReadable(userId: string, workspaceId: string, projectId: string, mediaId: string) {
      await access.requirePermission(userId, workspaceId, "media.view");
      await requireProject(workspaceId, projectId);
      const media = await db.mediaAsset.findUnique({ where: { id: mediaId } });
      assertProjectResource(workspaceId, projectId, media, "Медиафайл");
      return media;
    },

    /** Remove an uploaded asset that was never linked to a post or platform draft (e.g. failed attach). */
    async discardUnattached(
      userId: string,
      workspaceId: string,
      projectId: string,
      mediaId: string,
    ) {
      await access.requirePermission(userId, workspaceId, "media.upload");
      const media = await this.get(userId, workspaceId, projectId, mediaId);
      await db.$transaction(async (tx) => {
        await lockMediaAssetsForMutation(tx, workspaceId, [mediaId]);
        const [postLinks, draftLinks] = await Promise.all([
          tx.postMedia.count({ where: { mediaId } }),
          tx.platformDraftMedia.count({ where: { mediaId } }),
        ]);
        if (postLinks + draftLinks > 0) {
          throw new AccessError(409, "Нельзя удалить медиа, уже прикреплённое к контенту.");
        }
        await tx.mediaAsset.deleteMany({ where: { id: mediaId, workspaceId, projectId } });
      });
      const cleanup = await enqueueMediaCleanup(db, {
        workspaceId,
        storageKey: media.storageKey,
        storageDriver: media.storageDriver,
      });
      await processMediaCleanup(db, storage, cleanup.id);
    },
  };
}