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
import type { PublishOutcome } from "@/server/social/types";

function idempotencyKey(draftId: string, versionId: string) {
  return createHash("sha256").update(`${draftId}:${versionId}:platform-draft`).digest("hex");
}

const STALE_DRAFT_MS = 2 * 60 * 1000;
const terminalJob: PublishJobStatus[] = ["completed", "failed", "requires_manual_check"];
const retryableJob: PublishJobStatus[] = ["failed"];

function isUniqueConflict(error: unknown) {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "P2002");
}

export function createPlatformDraftPublishService(
  db: PrismaClient,
  adapters: DraftAdapterRegistry = createDefaultDraftAdapters(),
  options?: { now?: () => Date },
) {
  const access = createAccessService(db);
  const now = options?.now ?? (() => new Date());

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

  async function parkStaleDraftJobs(filter: { jobId?: string; draftId?: string }) {
    const staleBefore = new Date(now().getTime() - STALE_DRAFT_MS);
    const stale = await db.platformDraftPublishJob.findMany({
      where: {
        ...(filter.jobId ? { id: filter.jobId } : {}),
        ...(filter.draftId ? { draftId: filter.draftId } : {}),
        status: "processing",
        updatedAt: { lte: staleBefore },
      },
      select: { id: true, draftId: true },
    });
    for (const job of stale) {
      await db.$transaction(async (tx) => {
        const parked = await tx.platformDraftPublishJob.updateMany({
          where: { id: job.id, status: "processing", updatedAt: { lte: staleBefore } },
          data: {
            status: "requires_manual_check",
            lastError:
              "Обработчик остановился во время отправки. Внешний результат неизвестен — проверьте площадку вручную.",
          },
        });
        if (parked.count !== 1) {
          return;
        }
        await tx.platformDraft.update({
          where: { id: job.draftId },
          data: { status: "requires_manual_publishing" },
        });
      });
    }
  }

  return {
    async enqueue(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      enqueueOptions?: { scheduledAt?: Date | null },
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const { draft, version } = await loadDraftForPublish(workspaceId, projectId, draftId);
      const key = idempotencyKey(draftId, version.id);
      await parkStaleDraftJobs({ draftId });

      const existing = await db.platformDraftPublishJob.findUnique({ where: { idempotencyKey: key } });
      if (existing && !terminalJob.includes(existing.status)) {
        return existing;
      }
      if (existing?.status === "completed") {
        throw new AccessError(409, "Эта версия уже отправлена (защита от повтора).");
      }
      if (existing?.status === "requires_manual_check") {
        throw new AccessError(
          409,
          "Неопределённый результат публикации. Повторная отправка заблокирована до ручной проверки.",
        );
      }

      try {
        const job = await db.$transaction(async (tx) => {
          if (enqueueOptions?.scheduledAt) {
            await tx.platformDraft.update({
              where: { id: draftId },
              data: { scheduledAt: enqueueOptions.scheduledAt, status: "scheduled" },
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
      await parkStaleDraftJobs({ jobId });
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

      let outcome: PublishOutcome;
      try {
        outcome = await adapter.publishDraft({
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
      } catch {
        outcome = {
          kind: "unknown",
          code: "adapter_exception",
          message: "Адаптер завершился с неопределённым результатом. Повторная отправка заблокирована до ручной проверки.",
        };
      }

      const liveSuccess = adapter.integrationMode === "live";

      if (outcome.kind === "success") {
        return db.$transaction(async (tx) => {
          const persisted = await tx.platformDraftPublishJob.updateMany({
            where: { id: jobId, status: "processing" },
            data: {
              status: "completed",
              externalId: outcome.externalId ?? null,
              lastError: null,
            },
          });
          if (persisted.count !== 1) {
            return tx.platformDraftPublishJob.findUnique({ where: { id: jobId } });
          }
          await tx.platformDraft.update({
            where: { id: job.draftId },
            data: {
              status: liveSuccess ? "published" : "requires_manual_publishing",
            },
          });
          return tx.platformDraftPublishJob.findUnique({ where: { id: jobId } });
        });
      }

      if (outcome.kind === "unknown") {
        await db.$transaction(async (tx) => {
          const persisted = await tx.platformDraftPublishJob.updateMany({
            where: { id: jobId, status: "processing" },
            data: {
              status: "requires_manual_check",
              lastError: `${outcome.code}: ${outcome.message}`,
            },
          });
          if (persisted.count !== 1) {
            return;
          }
          await tx.platformDraft.update({
            where: { id: job.draftId },
            data: { status: "requires_manual_publishing" },
          });
        });
        return db.platformDraftPublishJob.findUnique({ where: { id: jobId } });
      }

      const current = await db.platformDraftPublishJob.findUnique({ where: { id: jobId } });
      const canRetryTemporary =
        outcome.kind === "temporary_failure" && (current?.attemptCount ?? 0) < (current?.maxAttempts ?? 0);
      const failedStatus: PublishJobStatus = canRetryTemporary ? "pending" : "failed";
      await db.$transaction(async (tx) => {
        const persisted = await tx.platformDraftPublishJob.updateMany({
          where: { id: jobId, status: "processing" },
          data: {
            status: failedStatus,
            lastError: `${outcome.code}: ${outcome.message}`,
          },
        });
        if (persisted.count !== 1) {
          return;
        }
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
