import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient, PublishAttemptKind, PublishJobStatus } from "@prisma/client";

import { AccessError, assertWorkspaceBound } from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { assertApprovedVersion } from "@/modules/collaboration/approval";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { deliverNotifications } from "@/modules/notifications/dispatch";
import { isLivePublishPlatform } from "@/modules/posts/platforms";
import { copyForPlatform } from "@/modules/posts/variants";
import { aggregatePostStatus } from "@/modules/publishing/aggregate";
import { defaultBackoffMs, nextBackoffMs } from "@/modules/publishing/backoff";
import { createDefaultAdapters, type AdapterRegistry, type PublishOutcome } from "@/server/social";
import { getPublishQueue, type QueueDriver } from "@/server/queue";

const STALE_CLAIM_MS = 2 * 60 * 1000;
const CLAIM_HEARTBEAT_MS = 30 * 1000;

const jobInclude = {
  post: {
    include: {
      project: true,
      targets: { orderBy: { platform: "asc" as const } },
      versions: { orderBy: { number: "desc" as const } },
      media: { include: { media: true }, orderBy: { sortOrder: "asc" as const } },
      schedule: true,
      shopProduct: true,
    },
  },
  attempts: { orderBy: { startedAt: "desc" as const } },
} satisfies Prisma.PublishJobInclude;

export type PublishJobRecord = Prisma.PublishJobGetPayload<{ include: typeof jobInclude }>;

const enqueueableTargetStatuses = ["approved", "scheduled", "failed", "queued"] as const;

const postLoadInclude = {
  targets: true,
  versions: { orderBy: { number: "desc" as const } },
  media: { include: { media: true }, orderBy: { sortOrder: "asc" as const } },
  schedule: true,
} satisfies Prisma.PostInclude;

type LoadedPost = Prisma.PostGetPayload<{ include: typeof postLoadInclude }>;

function currentVersion(post: { versions: LoadedPost["versions"] }) {
  return post.versions.find((version) => !version.supersededAt) ?? post.versions[0] ?? null;
}

function jobKey(postId: string, versionId: string) {
  return `post:${postId}:version:${versionId}`;
}

function lastAttempt(attempts: Array<{ targetId: string; kind: PublishAttemptKind; attemptNumber: number }>, targetId: string) {
  return attempts
    .filter((attempt) => attempt.targetId === targetId)
    .sort((left, right) => right.attemptNumber - left.attemptNumber)[0];
}

function statusFromKind(kind: PublishAttemptKind) {
  if (kind === "success") {
    return "published" as const;
  }
  if (kind === "unknown") {
    return "requires_manual_check" as const;
  }
  return "failed" as const;
}

function isActiveJob(status: PublishJobStatus) {
  return status === "pending" || status === "claimed" || status === "processing";
}

export function createPublishService(
  db: PrismaClient,
  options?: {
    queue?: QueueDriver;
    adapters?: AdapterRegistry;
    backoff?: number[];
    now?: () => Date;
    leaseHeartbeatMs?: number;
  },
) {
  const access = createAccessService(db);
  const queue = options?.queue ?? getPublishQueue();
  const adapters = options?.adapters ?? createDefaultAdapters(db);
  const backoff = options?.backoff ?? defaultBackoffMs;
  const now = options?.now ?? (() => new Date());
  const leaseHeartbeatMs = options?.leaseHeartbeatMs ?? CLAIM_HEARTBEAT_MS;

  async function loadBoundPost(workspaceId: string, postId: string) {
    const post = await db.post.findUnique({
      where: { id: postId },
      include: postLoadInclude,
    });
    assertWorkspaceBound(workspaceId, post, "Публикация");
    return post;
  }

  async function dispatch(jobId: string, delayMs = 0) {
    try {
      await queue.addPublishJob(jobId, delayMs);
    } catch (error) {
      const message =
        error instanceof AccessError
          ? error.message
          : "Диспетчер очереди недоступен: требуется настройка интеграции Redis/BullMQ.";
      await db.publishJob.update({
        where: { id: jobId },
        data: { lastError: message },
      });
      throw error instanceof AccessError ? error : new AccessError(400, message);
    }
  }

  async function renewClaim(jobId: string, claimToken: string) {
    const renewed = await db.publishJob.updateMany({
      where: { id: jobId, status: "processing", claimedBy: claimToken },
      data: { claimedAt: now() },
    });
    return renewed.count === 1;
  }

  async function recoverStaleJobs(
    at = now(),
    scope: { postId?: string; workspaceId?: string } = {},
  ) {
    const staleBefore = new Date(at.getTime() - STALE_CLAIM_MS);
    const scoped = {
      ...(scope.postId ? { postId: scope.postId } : {}),
      ...(scope.workspaceId ? { workspaceId: scope.workspaceId } : {}),
    };

    await db.publishJob.updateMany({
      where: {
        ...scoped,
        status: "claimed",
        claimedAt: { lte: staleBefore },
      },
      data: { status: "pending", claimedAt: null, claimedBy: null },
    });

    const staleProcessing = await db.publishJob.findMany({
      where: {
        ...scoped,
        status: "processing",
        claimedAt: { lte: staleBefore },
      },
      select: { id: true, postId: true },
    });

    for (const job of staleProcessing) {
      const recovered = await db.publishJob.updateMany({
        where: {
          id: job.id,
          status: "processing",
          claimedAt: { lte: staleBefore },
        },
        data: {
          status: "requires_manual_check",
          claimedAt: null,
          claimedBy: null,
          lastError: "Истёк срок обработки. Результат внешней публикации не подтверждён; требуется ручная проверка.",
        },
      });
      if (recovered.count !== 1) {
        continue;
      }
      await db.post.update({
        where: { id: job.postId },
        data: { status: "failed" },
      });
      await db.postTarget.updateMany({
        where: { postId: job.postId, status: "publishing" },
        data: {
          status: "requires_manual_check",
          lastError: "Результат внешней публикации не подтверждён; автоматический повтор заблокирован.",
        },
      });
    }
  }

  async function releaseStalePublish(post: LoadedPost) {
    await recoverStaleJobs(now(), { postId: post.id });
    return loadBoundPost(post.workspaceId, post.id);
  }

  async function createOrReuseJob(post: LoadedPost, actorId: string | null) {
    post = await releaseStalePublish(post);
    const version = currentVersion(post);
    if (!version) {
      throw new AccessError(400, "У публикации нет версии для отправки.");
    }
    if (post.targets.length === 0) {
      throw new AccessError(400, "Добавьте хотя бы одну цель публикации.");
    }
    if (post.status === "cancelled") {
      throw new AccessError(403, "Отменённую публикацию нельзя ставить в очередь.");
    }
    if (post.status === "publishing") {
      throw new AccessError(403, "Публикация уже обрабатывается.");
    }
    await assertApprovedVersion(db, post);

    const retryable = post.targets.filter((target) =>
      enqueueableTargetStatuses.includes(target.status as (typeof enqueueableTargetStatuses)[number]),
    );
    if (retryable.length === 0) {
      const allDone = post.targets.every((target) => target.status === "published" || target.status === "cancelled");
      throw new AccessError(
        400,
        allDone
          ? "Все цели уже опубликованы, повторная отправка запрещена."
          : "Нет целей, которые можно поставить в очередь. Успешные и неопределённые цели повторно не отправляются.",
      );
    }

    const key = jobKey(post.id, version.id);

    const result = await db.$transaction(async (tx) => {
      const existing = await tx.publishJob.findUnique({ where: { idempotencyKey: key } });
      if (existing && isActiveJob(existing.status)) {
        return { job: existing, created: false as const, dispatch: existing.status === "pending" };
      }

      await tx.post.update({
        where: { id: post.id },
        data: { status: "queued" },
      });
      await tx.postTarget.updateMany({
        where: { postId: post.id, status: { in: [...enqueueableTargetStatuses] } },
        data: { status: "queued", lastError: null },
      });

      if (existing) {
        const job = await tx.publishJob.update({
          where: { id: existing.id },
          data: {
            status: "pending",
            attemptCount: 0,
            claimedAt: null,
            claimedBy: null,
            nextAttemptAt: null,
            lastError: null,
            createdById: actorId,
          },
        });
        await tx.auditLog.create({
          data: {
            action: "RETRY_PUBLISH_JOB",
            entityType: "publish_job",
            entityId: job.id,
            actorId,
            details: post.id,
          },
        });
        return { job, created: false as const, dispatch: true as const };
      }

      try {
        const job = await tx.publishJob.create({
          data: {
            workspaceId: post.workspaceId,
            postId: post.id,
            postVersionId: version.id,
            idempotencyKey: key,
            status: "pending",
            createdById: actorId,
          },
        });
        await tx.auditLog.create({
          data: {
            action: "ENQUEUE_PUBLISH_JOB",
            entityType: "publish_job",
            entityId: job.id,
            actorId,
            details: key,
          },
        });
        return { job, created: true as const, dispatch: true as const };
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "P2002") {
          const job = await tx.publishJob.findUniqueOrThrow({ where: { idempotencyKey: key } });
          return { job, created: false as const, dispatch: isActiveJob(job.status) && job.status === "pending" };
        }
        throw error;
      }
    });

    return result;
  }

  return {
    async list(userId: string, workspaceId: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      return db.publishJob.findMany({
        where: { workspaceId },
        include: jobInclude,
        orderBy: { createdAt: "desc" },
        take: 50,
      });
    },

    async getForPost(userId: string, workspaceId: string, postId: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      await loadBoundPost(workspaceId, postId);
      return db.publishJob.findFirst({
        where: { workspaceId, postId },
        include: jobInclude,
        orderBy: { createdAt: "desc" },
      });
    },

    async enqueue(userId: string, workspaceId: string, postId: string) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const post = await loadBoundPost(workspaceId, postId);
      const { job, dispatch: shouldDispatch } = await createOrReuseJob(post, userId);
      if (shouldDispatch) {
        await dispatch(job.id);
      }
      return db.publishJob.findUniqueOrThrow({ where: { id: job.id }, include: jobInclude });
    },

    async publishNow(userId: string, workspaceId: string, postId: string) {
      const membership = await access.requirePermission(userId, workspaceId, "post.update");
      if (membership.role !== "Owner" && membership.role !== "Admin") {
        throw new AccessError(403, "Опубликовать сразу могут Owner и Admin. Editor отправляет на согласование.");
      }
      await access.requirePermission(userId, workspaceId, "post.approve");

      let post = await releaseStalePublish(await loadBoundPost(workspaceId, postId));
      await db.postTarget.updateMany({
        where: { postId: post.id, status: "requires_manual_check" },
        data: { status: "failed", lastError: "Повтор после неопределённого результата по кнопке «Опубликовать сейчас»." },
      });
      post = await loadBoundPost(workspaceId, postId);
      const version = currentVersion(post);
      if (!version?.title.trim() || !version.body.trim()) {
        throw new AccessError(400, "Сохраните заголовок и текст, прежде чем публиковать.");
      }
      const liveTargets = post.targets.filter(
        (target) => isLivePublishPlatform(target.platform) && target.status !== "cancelled",
      );
      if (liveTargets.length === 0) {
        throw new AccessError(400, "Отметьте Telegram или ВКонтакте в черновике.");
      }

      const collab = createCollaborationService(db);
      if (post.status === "draft" || post.status === "scheduled" || post.status === "failed") {
        await collab.submitForApproval(userId, workspaceId, post.id);
        await collab.approve(userId, workspaceId, post.id, "Самосогласование Owner");
      } else if (post.status === "pending_approval") {
        await collab.approve(userId, workspaceId, post.id, "Самосогласование Owner");
      }

      const job = await this.enqueue(userId, workspaceId, post.id);
      const processed = await this.processJob(job.id, `publish-now:${userId}`);
      if (processed.skipped && processed.job && isActiveJob(processed.job.status)) {
        for (let attempt = 0; attempt < 40; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          const current = await db.publishJob.findUnique({ where: { id: job.id }, include: jobInclude });
          if (current && !isActiveJob(current.status)) {
            return current;
          }
        }
      }
      return processed.job ?? job;
    },

    async enqueueDueSchedules(at = now(), workspaceId?: string) {
      const due = await db.schedule.findMany({
        where: {
          workspaceId: workspaceId || undefined,
          startsAt: { lte: at },
          post: { status: "scheduled" },
        },
        include: { post: { include: postLoadInclude } },
      });

      const jobs = [];
      for (const row of due) {
        try {
          const { job, dispatch: shouldDispatch } = await createOrReuseJob(row.post, null);
          if (shouldDispatch) {
            await dispatch(job.id);
          }
          jobs.push(job);
        } catch (error) {
          if (error instanceof AccessError) {
            continue;
          }
          throw error;
        }
      }
      return jobs;
    },

    async claim(jobId: string, workerId: string, at = now()) {
      const claimToken = `${workerId}:${randomUUID()}`;
      const claimed = await db.publishJob.updateMany({
        where: {
          id: jobId,
          status: "pending",
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: at } }],
        },
        data: {
          status: "claimed",
          claimedAt: at,
          claimedBy: claimToken,
          attemptCount: { increment: 1 },
        },
      });
      if (claimed.count !== 1) {
        return null;
      }
      return db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude });
    },

    async processJob(jobId: string, workerId: string, at = now()) {
      const claimed = await this.claim(jobId, workerId, at);
      if (!claimed?.claimedBy) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }

      const claimToken = claimed.claimedBy;
      let heartbeatInFlight = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

      try {
      const processing = await db.$transaction(async (tx) => {
        const updated = await tx.publishJob.updateMany({
          where: { id: jobId, status: "claimed", claimedBy: claimToken },
          data: { status: "processing", claimedAt: now() },
        });
        if (updated.count !== 1) return false;
        await tx.post.update({
          where: { id: claimed.postId },
          data: { status: "publishing" },
        });
        return true;
      });
      if (!processing) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }
      heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight) return;
        heartbeatInFlight = true;
        void renewClaim(jobId, claimToken)
          .catch(() => false)
          .finally(() => {
            heartbeatInFlight = false;
          });
      }, leaseHeartbeatMs);
      heartbeatTimer.unref?.();
      const version =
        claimed.post.versions.find((item) => item.id === claimed.postVersionId) ?? currentVersion(claimed.post);
      if (!version) {
        const finalized = await db.publishJob.updateMany({
          where: { id: jobId, status: "processing", claimedBy: claimToken },
          data: {
            status: "failed",
            claimedAt: null,
            claimedBy: null,
            lastError: "Нет версии публикации для отправки.",
          },
        });
        if (finalized.count === 1) {
          await db.post.update({
            where: { id: claimed.postId },
            data: { status: "failed" },
          });
        }
        return {
          skipped: finalized.count !== 1,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }

      const attemptNumber = claimed.attemptCount;
      const eligible = claimed.post.targets.filter((target) => {
        if (target.status === "published" || target.status === "cancelled" || target.status === "requires_manual_check") {
          return false;
        }
        if (target.status === "queued" || target.status === "publishing") {
          return true;
        }
        if (target.status === "failed") {
          return attemptNumber <= 1 || lastAttempt(claimed.attempts, target.id)?.kind === "temporary_failure";
        }
        return false;
      });

      for (const target of eligible) {
        const targetStarted = await db.$transaction(async (tx) => {
          const renewed = await tx.publishJob.updateMany({
            where: { id: jobId, status: "processing", claimedBy: claimToken },
            data: { claimedAt: now() },
          });
          if (renewed.count !== 1) return false;
          const updated = await tx.postTarget.updateMany({
            where: { id: target.id, status: { in: ["queued", "failed", "publishing"] } },
            data: { status: "publishing" },
          });
          return updated.count === 1;
        });
        if (!targetStarted) {
          return {
            skipped: true as const,
            job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
          };
        }

        const startedAt = now();
        let outcome: PublishOutcome;
        try {
          const copy = copyForPlatform(version, target.platform);
          outcome = await adapters.get(target.platform).publish({
            platform: target.platform,
            workspaceId: claimed.workspaceId,
            postId: claimed.postId,
            targetId: target.id,
            versionId: version.id,
            title: copy.title,
            body: copy.body,
            mediaKeys: claimed.post.media.map((item) => item.media.storageKey),
            market: claimed.post.shopProduct
              ? {
                  title: claimed.post.shopProduct.title,
                  priceText: claimed.post.shopProduct.priceText,
                  url: claimed.post.shopProduct.sourceUrl,
                  shop: claimed.post.shopProduct.shop,
                }
              : undefined,
          });
        } catch {
          outcome = {
            kind: "unknown",
            code: "adapter_exception",
            message: "Адаптер завершился с неопределённым результатом. Повторная отправка заблокирована до ручной проверки.",
          };
        }
        const finishedAt = now();

        const persisted = await db.$transaction(async (tx) => {
          const renewed = await tx.publishJob.updateMany({
            where: { id: jobId, status: "processing", claimedBy: claimToken },
            data: { claimedAt: now() },
          });
          if (renewed.count !== 1) return false;

          await tx.publishAttempt.upsert({
            where: {
              jobId_targetId_attemptNumber: {
                jobId,
                targetId: target.id,
                attemptNumber,
              },
            },
            create: {
              jobId,
              targetId: target.id,
              platform: target.platform,
              kind: outcome.kind,
              attemptNumber,
              errorCode: outcome.kind === "success" ? null : outcome.code,
              errorMessage: outcome.kind === "success" ? null : outcome.message,
              externalId: outcome.kind === "success" ? outcome.externalId : null,
              startedAt,
              finishedAt,
            },
            update: {
              kind: outcome.kind,
              errorCode: outcome.kind === "success" ? null : outcome.code,
              errorMessage: outcome.kind === "success" ? null : outcome.message,
              externalId: outcome.kind === "success" ? outcome.externalId : null,
              startedAt,
              finishedAt,
            },
          });

          const targetUpdated = await tx.postTarget.updateMany({
            where: { id: target.id, status: "publishing" },
            data: {
              status: statusFromKind(outcome.kind),
              externalId: outcome.kind === "success" ? (outcome.externalId ?? target.externalId) : target.externalId,
              lastError: outcome.kind === "success" ? null : `${outcome.code}: ${outcome.message}`,
            },
          });
          if (targetUpdated.count !== 1) {
            throw new Error("Потеряна аренда задания до сохранения результата публикации.");
          }

          await tx.auditLog.create({
            data: {
              action: "PUBLISH_ATTEMPT",
              entityType: "post_target",
              entityId: target.id,
              actorId: claimed.createdById,
              details: `${target.platform}:${outcome.kind}:${attemptNumber}`,
            },
          });
          return true;
        });
        if (!persisted) {
          return {
            skipped: true as const,
            job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
          };
        }
      }

      const post = await db.post.findUniqueOrThrow({
        where: { id: claimed.postId },
        include: { targets: true },
      });
      const attempts = await db.publishAttempt.findMany({
        where: { jobId },
        orderBy: { attemptNumber: "desc" },
      });

      const temporaryIds = post.targets
        .filter((target) => target.status === "failed" && lastAttempt(attempts, target.id)?.kind === "temporary_failure")
        .map((target) => target.id);
      const hasUnknown = post.targets.some((target) => target.status === "requires_manual_check");
      const postStatus = aggregatePostStatus(post.targets);

      let jobStatus: PublishJobStatus;
      let nextAttemptAt: Date | null = null;
      let lastError: string | null = null;

      if (postStatus === "published") {
        jobStatus = "completed";
      } else if (temporaryIds.length > 0 && claimed.attemptCount < claimed.maxAttempts) {
        jobStatus = "pending";
        nextAttemptAt = new Date(at.getTime() + nextBackoffMs(claimed.attemptCount, backoff));
        lastError = "Есть временные ошибки, будет повтор без повторной отправки успешных целей.";
        await db.postTarget.updateMany({
          where: { id: { in: temporaryIds } },
          data: { status: "queued" },
        });
      } else if (hasUnknown) {
        jobStatus = "requires_manual_check";
        lastError = "Неопределённый результат публикации. Повторная отправка заблокирована.";
      } else {
        jobStatus = "failed";
        lastError = post.targets
          .filter((target) => target.lastError && target.status !== "cancelled")
          .map((target) => `${target.platform}: ${target.lastError}`)
          .join("; ");
      }

      if (!(await renewClaim(jobId, claimToken))) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }
      const finalized = await db.publishJob.updateMany({
        where: { id: jobId, status: "processing", claimedBy: claimToken },
        data: { status: jobStatus, nextAttemptAt, lastError, claimedAt: null, claimedBy: null },
      });
      if (finalized.count !== 1) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }
      await db.post.update({
        where: { id: post.id },
        data: {
          status: jobStatus === "completed" ? "published" : jobStatus === "pending" ? "queued" : postStatus,
        },
      });

      if (jobStatus === "pending") {
        try {
          await queue.addPublishJob(jobId, nextBackoffMs(claimed.attemptCount, backoff));
        } catch (error) {
          const queueError = error instanceof AccessError
            ? error.message
            : "Диспетчер очереди недоступен.";
          await db.publishJob.updateMany({
            where: { id: jobId, status: "pending", claimedBy: null },
            data: { lastError: `${lastError} ${queueError}` },
          });
        }
      }

      if (jobStatus === "completed" || jobStatus === "failed" || jobStatus === "requires_manual_check") {
        const owners = await db.workspaceMember.findMany({
          where: { workspaceId: claimed.workspaceId, role: { in: ["Owner", "Admin"] } },
          select: { userId: true },
        });
        await deliverNotifications(db, {
          workspaceId: claimed.workspaceId,
          userIds: [...owners.map((item) => item.userId), claimed.createdById ?? ""],
          type: "publish_job",
          title: jobStatus === "completed" ? "Публикация выполнена" : "Публикация не выполнена",
          body: lastError?.slice(0, 180) || "Задание очереди завершено.",
          entityType: "publish_job",
          entityId: jobId,
        });
      }

      return {
        skipped: false as const,
        job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
      };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Внутренняя ошибка публикации.";
        const recovered = await db.publishJob.updateMany({
          where: { id: jobId, status: "processing", claimedBy: claimToken },
          data: {
            status: "requires_manual_check",
            claimedAt: null,
            claimedBy: null,
            lastError: `Результат обработки не подтверждён: ${message}`,
          },
        });
        if (recovered.count === 1) {
          await db.post.update({
            where: { id: claimed.postId },
            data: { status: "failed" },
          });
          await db.postTarget.updateMany({
            where: { postId: claimed.postId, status: "publishing" },
            data: {
              status: "requires_manual_check",
              lastError: "Результат внешней публикации не подтверждён; автоматический повтор заблокирован.",
            },
          });
        }
        return {
          skipped: recovered.count !== 1,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },

    async processDueJobs(workerId: string, at = now(), workspaceId?: string) {
      await recoverStaleJobs(at, { workspaceId });
      const due = await db.publishJob.findMany({
        where: {
          workspaceId: workspaceId || undefined,
          status: "pending",
          OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: at } }],
        },
        orderBy: { createdAt: "asc" },
        take: 20,
      });
      const results = [];
      for (const job of due) {
        results.push(await this.processJob(job.id, workerId, at));
      }
      return results;
    },

    async runWorkspaceQueue(userId: string, workspaceId: string, workerId: string) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const due = await this.enqueueDueSchedules(now(), workspaceId);
      const processed = await this.processDueJobs(workerId, now(), workspaceId);
      return { due, processed };
    },
  };
}
