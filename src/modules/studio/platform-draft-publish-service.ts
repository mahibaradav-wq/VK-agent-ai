import type { PrismaClient, PublishJobStatus } from "@prisma/client";
import { createHash } from "node:crypto";

import {
  AccessError,
  assertProjectResource,
  assertWorkspaceBound,
} from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import type { DraftAdapterRegistry } from "@/server/social/draft-adapter-types";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";

function idempotencyKey(draftId: string, versionId: string) {
  return createHash("sha256").update(`${draftId}:${versionId}:platform-draft`).digest("hex");
}

const terminalJob: PublishJobStatus[] = ["completed", "failed", "requires_manual_check"];
const retryableJob: PublishJobStatus[] = ["failed", "requires_manual_check"];

function isUniqueConflict(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

export function createPlatformDraftPublishService(
  db: PrismaClient,
  adapters: DraftAdapterRegistry = createDefaultDraftAdapters(),
) {
  const access = createAccessService(db);

  async function loadDraftForPublish(workspaceId: string, projectId: string, draftId: string) {
    const draft = await db.platformDraft.findUnique({
      where: { id: draftId },
      include: {
        versions: { orderBy: { number: "desc" } },
        media: { include: { media: true } },
      },
    });
    assertProjectResource(workspaceId, projectId, draft, "Материал площадки");
    const version = draft!.versions.find((item) => !item.supersededAt) ?? draft!.versions[0];
    if (!version) {
      throw new AccessError(409, "Нет версии материала для публикации.");
    }
    return { draft: draft!, version };
  }

  return {
    async enqueue(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      options?: { scheduledAt?: Date | null },
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const { draft, version } = await loadDraftForPublish(workspaceId, projectId, draftId);
      const key = idempotencyKey(draftId, version.id);

      const existing = await db.platformDraftPublishJob.findUnique({ where: { idempotencyKey: key } });
      if (existing && !terminalJob.includes(existing.status)) {
        return existing;
      }
      if (existing?.status === "completed") {
        throw new AccessError(409, "Эта версия уже отправлена (защита от повтора).");
      }

      try {
        const job = await db.$transaction(async (tx) => {
          if (options?.scheduledAt) {
            await tx.platformDraft.update({
              where: { id: draftId },
              data: { scheduledAt: options.scheduledAt, status: "scheduled" },
            });
          } else {
            await tx.platformDraft.update({
              where: { id: draftId },
              data: { status: "queued" },
            });
          }

          if (existing && retryableJob.includes(existing.status)) {
            return tx.platformDraftPublishJob.update({
              where: { id: existing.id },
              data: {
                status: "pending",
                lastError: null,
                externalId: null,
              },
            });
          }

          return tx.platformDraftPublishJob.create({
            data: {
              workspaceId,
              projectId,
              draftId,
              draftVersionId: version.id,
              platform: draft.platform,
              idempotencyKey: key,
              createdById: userId,
              status: "pending",
            },
          });
        });

        return job;
      } catch (error) {
        if (!isUniqueConflict(error)) {
          throw error;
        }
        const raced = await db.platformDraftPublishJob.findUnique({ where: { idempotencyKey: key } });
        if (raced && !terminalJob.includes(raced.status)) {
          return raced;
        }
        if (raced?.status === "completed") {
          throw new AccessError(409, "Эта версия уже отправлена (защита от повтора).");
        }
        throw error;
      }
    },

    async processJob(jobId: string) {
      const job = await db.platformDraftPublishJob.findUnique({
        where: { id: jobId },
        include: {
          draftVersion: true,
          draft: { include: { media: { include: { media: true } } } },
        },
      });
      if (!job || terminalJob.includes(job.status)) {
        return job;
      }

      assertWorkspaceBound(job.workspaceId, job, "Задание публикации");
      const claimed = await db.platformDraftPublishJob.updateMany({
        where: { id: jobId, status: "pending" },
        data: { status: "processing", attemptCount: { increment: 1 } },
      });
      if (claimed.count !== 1) {
        return db.platformDraftPublishJob.findUnique({ where: { id: jobId } });
      }

      const adapter = adapters.get(job.platform);
      const mediaKeys = job.draft.media.map((item) => item.media.storageKey);

      await db.platformDraft.update({
        where: { id: job.draftId },
        data: { status: "publishing" },
      });

      const outcome = await adapter.publishDraft({
        platform: job.platform,
        workspaceId: job.workspaceId,
        projectId: job.projectId,
        draftId: job.draftId,
        draftVersionId: job.draftVersionId,
        title: job.draftVersion.title,
        body: job.draftVersion.body,
        bodyJson: job.draftVersion.bodyJson,
        mediaKeys,
      });

      const liveSuccess = adapter.integrationMode === "live";

      if (outcome.kind === "success") {
        return db.$transaction(async (tx) => {
          await tx.platformDraftPublishJob.update({
            where: { id: jobId },
            data: {
              status: "completed",
              externalId: outcome.externalId ?? null,
              lastError: null,
            },
          });
          await tx.platformDraft.update({
            where: { id: job.draftId },
            data: {
              status: liveSuccess ? "published" : "requires_manual_publishing",
            },
          });
          return tx.platformDraftPublishJob.findUnique({ where: { id: jobId } });
        });
      }

      const failedStatus = outcome.kind === "permanent_failure" ? "failed" : "pending";
      await db.$transaction(async (tx) => {
        await tx.platformDraftPublishJob.update({
          where: { id: jobId },
          data: {
            status: failedStatus,
            lastError: `${outcome.code}: ${outcome.message}`,
          },
        });
        await tx.platformDraft.update({
          where: { id: job.draftId },
          data: { status: "failed" },
        });
      });
      return db.platformDraftPublishJob.findUnique({ where: { id: jobId } });
    },

    async listJobs(userId: string, workspaceId: string, projectId: string, draftId?: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      return db.platformDraftPublishJob.findMany({
        where: {
          workspaceId,
          projectId,
          ...(draftId ? { draftId } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });
    },
  };
}
