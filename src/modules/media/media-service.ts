import { randomUUID } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import {
  AccessError,
  assertActiveProject,
  assertProjectResource,
  assertWorkspaceBound,
} from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { validateMediaFile } from "@/modules/media/file-validation";
import type { StorageDriver } from "@/server/storage/types";

export function createMediaService(db: PrismaClient, storage: StorageDriver) {
  const access = createAccessService(db);

  async function requireProject(workspaceId: string, projectId: string) {
    const project = await db.project.findUnique({ where: { id: projectId } });
    assertActiveProject(workspaceId, project);
    return project;
  }

  return {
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
      const stored = await storage.put(key, input.bytes, validated.mimeType);

      const media = await db.mediaAsset.create({
        data: {
          workspaceId,
          projectId,
          uploadedById: userId,
          originalName: input.filename.trim() || "file",
          mimeType: validated.mimeType,
          sizeBytes: validated.sizeBytes,
          storageKey: stored.key,
          storageDriver: stored.driver,
        },
      });
      await db.auditLog.create({
        data: {
          action: "UPLOAD_MEDIA",
          entityType: "media",
          entityId: media.id,
          actorId: userId,
          details: `${validated.mimeType}:${validated.sizeBytes}`,
        },
      });
      return media;
    },

    /** Resolve media by id for same-workspace callers (e.g. streaming route) without trusting client projectId. */
    async assertReadable(userId: string, workspaceId: string, mediaId: string) {
      await access.requirePermission(userId, workspaceId, "media.view");
      const media = await db.mediaAsset.findUnique({ where: { id: mediaId } });
      assertWorkspaceBound(workspaceId, media, "Медиафайл");
      await requireProject(workspaceId, media.projectId);
      return media;
    },
  };
}