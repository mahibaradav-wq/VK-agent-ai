import type { PrismaClient, PublishJobStatus } from "@prisma/client";
import { createHash } from "node:crypto";

import {
  AccessError,
  assertProjectResource,
  assertWorkspaceBound,
} from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { studioPlatformMeta } from "@/modules/studio/platforms";
import type { DraftAdapterRegistry } from "@/server/social/draft-adapter-types";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";

function idempotencyKey(draftId: string, versionId: string) {
  return createHash("sha256").update(`${draftId}:${versionId}:platform-draft`).digest("hex");
}

const terminalJob: PublishJobStatus[] = ["completed", "failed", "requires_manual_check"];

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
      const adapter = adapters.get(job.platform);
      const mediaKeys = job.draft.media.map((item) => item.media.storageKey);

      await db.platformDraftPublishJob.update({
        where: { id: jobId },
        data: { status: "processing", attemptCount: { increment: 1 } },
      });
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

      const meta = studioPlatformMeta(job.platform);
      const manual = adapter.integrationMode === "manual_export";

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
              status: manual || meta?.livePublish === false ? "requires_manual_publishing" : "published",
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