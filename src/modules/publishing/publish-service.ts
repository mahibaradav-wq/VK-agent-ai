import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient, PublishAttemptKind, PublishJobStatus } from "@prisma/client";

import { AccessError, assertActiveProject, assertWorkspaceBound } from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { assertApprovedVersion } from "@/modules/collaboration/approval";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { deliverNotifications } from "@/modules/notifications/dispatch";
import { isLivePublishPlatform } from "@/modules/posts/platforms";
import { copyForPlatform } from "@/modules/posts/variants";
import { aggregatePostStatus } from "@/modules/publishing/aggregate";
import { defaultBackoffMs, nextBackoffMs } from "@/modules/publishing/backoff";
import {
  assertManualResendVersionCurrent,
  isManualResendPendingTarget,
  isManualResendQueuedTarget,
  loadManualResendVersionBinding,
  manualResendAttemptId,
  manualResendMarker,
  manualResendPendingAttemptId,
  manualResendPendingMarker,
  postHasPendingManualResend,
  selectTargetsForEnqueue,
} from "@/modules/publishing/manual-resend";
import { getPublishCoordination } from "@/modules/publishing/publish-coordination";
import {
  currentTransactionBackendPid,
  isPrismaSerializationFailure,
  isPublishJobBlockingManualAuthorize,
  isPublishJobClaimable,
  lockPostById,
  lockPublishJobById,
  type LockedPublishJobRow,
} from "@/modules/publishing/publish-job-lock";
import { createDefaultAdapters, type AdapterRegistry, type PublishOutcome } from "@/server/social";
import { isVkManualPhoto } from "@/modules/social/vk-manual";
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

export const AUTHORIZE_MANUAL_RESEND_ACTION = "AUTHORIZE_MANUAL_RESEND";

const TELEGRAM_PARTIAL_CODE = "telegram_partial";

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

async function authorizedManualResendAttemptIds(db: PrismaClient, attemptIds: string[]) {
  if (attemptIds.length === 0) {
    return new Set<string>();
  }
  const audits = await db.auditLog.findMany({
    where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: { in: attemptIds } },
    select: { entityId: true },
  });
  return new Set(audits.map((row) => row.entityId));
}

type TargetForEligibility = {
  id: string;
  status: string;
  lastError: string | null;
  platform: string;
  externalId: string | null;
};

async function resolveProcessEligibleTargets(
  db: PrismaClient,
  targets: TargetForEligibility[],
  attempts: Array<{ targetId: string; kind: PublishAttemptKind; attemptNumber: number }>,
  attemptNumber: number,
) {
  const manualQueued = targets.filter(isManualResendQueuedTarget);
  const manualAttemptIds = manualQueued
    .map((target) => manualResendAttemptId(target.lastError))
    .filter((id): id is string => Boolean(id));
  const authorizedManual = await authorizedManualResendAttemptIds(db, manualAttemptIds);
  const manualResendMode = manualQueued.some((target) => {
    const id = manualResendAttemptId(target.lastError);
    return id !== null && authorizedManual.has(id);
  });

  return targets.filter((target) => {
    if (target.status === "published" || target.status === "cancelled" || target.status === "requires_manual_check") {
      return false;
    }

    const markerAttemptId = manualResendAttemptId(target.lastError);

    if (manualResendMode) {
      if (target.status !== "queued" || !markerAttemptId || !authorizedManual.has(markerAttemptId)) {
        return false;
      }
      return true;
    }

    if (markerAttemptId) {
      return false;
    }

    if (target.status === "queued" || target.status === "publishing") {
      return true;
    }
    if (target.status === "failed") {
      return attemptNumber <= 1 || lastAttempt(attempts, target.id)?.kind === "temporary_failure";
    }
    return false;
  });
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

  async function runPublishJobLockHooks(tx: Prisma.TransactionClient, locked: LockedPublishJobRow) {
    const coordination = getPublishCoordination();
    if (coordination) {
      const pid = await currentTransactionBackendPid(tx);
      if (pid) {
        coordination.holderBackendPid = pid;
      }
    }
    await coordination?.onPublishJobLocked?.(locked);
    await coordination?.afterPublishJobLock?.(locked);
    await coordination?.pauseAfterPublishJobLock?.();
  }

  async function promoteAuthorizedManualResendTargets(tx: Prisma.TransactionClient, postId: string) {
    const targets = await tx.postTarget.findMany({ where: { postId } });
    for (const target of targets) {
      const attemptId = manualResendPendingAttemptId(target.lastError);
      if (!attemptId || !isManualResendPendingTarget(target)) {
        continue;
      }
      const audit = await tx.auditLog.findFirst({
        where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attemptId },
      });
      if (!audit) {
        continue;
      }
      await tx.postTarget.updateMany({
        where: {
          id: target.id,
          status: "requires_manual_check",
          lastError: manualResendPendingMarker(attemptId),
        },
        data: {
          status: "queued",
          lastError: manualResendMarker(attemptId),
        },
      });
    }
  }

  async function loadBoundPost(workspaceId: string, postId: string) {
    const post = await db.post.findUnique({
      where: { id: postId },
      include: { ...postLoadInclude, project: true },
    });
    assertWorkspaceBound(workspaceId, post, "Публикация");
    assertActiveProject(workspaceId, post.project);
    return post;
  }


  async function stopArchivedProjectJob(jobId: string, claimToken?: string) {
    const job = await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude });
    if (!job?.post.project.archivedAt) return "continue" as const;

    const reason = "Проект архивирован. Публикация остановлена; проверьте внешние площадки вручную, если отправка уже начиналась.";
    const stopped = await db.$transaction(async (tx) => {
      if (claimToken) {
        const owned = await tx.publishJob.updateMany({
          where: { id: job.id, claimedBy: claimToken, status: { in: ["claimed", "processing"] } },
          data: { claimedAt: now() },
        });
        if (owned.count !== 1) {
          return false;
        }
      }
      const targets = await tx.postTarget.findMany({ where: { postId: job.postId }, select: { status: true } });
      const hasInFlight = targets.some((target) => target.status === "publishing");
      await tx.postTarget.updateMany({
        where: { postId: job.postId, status: { in: ["draft", "pending_approval", "approved", "scheduled", "queued", "failed"] } },
        data: { status: "cancelled", lastError: reason },
      });
      if (hasInFlight) {
        await tx.postTarget.updateMany({
          where: { postId: job.postId, status: "publishing" },
          data: { status: "requires_manual_check", lastError: reason },
        });
      }
      const updatedTargets = await tx.postTarget.findMany({
        where: { postId: job.postId },
        select: { status: true },
      });
      const postStatus = aggregatePostStatus(updatedTargets);
      await tx.post.update({
        where: { id: job.postId },
        data: { status: postStatus },
      });
      const jobStatus: PublishJobStatus = hasInFlight || postStatus === "requires_manual_check"
        ? "requires_manual_check"
        : postStatus === "published"
          ? "completed"
          : "failed";
      const finalized = await tx.publishJob.updateMany({
        where: claimToken
          ? { id: job.id, claimedBy: claimToken, status: { in: ["claimed", "processing"] } }
          : { id: job.id, status: { in: ["pending", "claimed", "processing"] } },
        data: {
          status: jobStatus,
          nextAttemptAt: null,
          claimedAt: null,
          claimedBy: null,
          lastError: reason,
        },
      });
      return finalized.count === 1;
    });
    if (!stopped) {
      return claimToken ? ("lost_lease" as const) : ("continue" as const);
    }
    return "stopped" as const;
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

  async function parkStalePublishJobs(filter: { postId?: string; workspaceId?: string }, staleBefore: Date) {
    const scope = {
      ...(filter.postId ? { postId: filter.postId } : {}),
      ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
    };
    const staleClaimed = await db.publishJob.findMany({
      where: { ...scope, status: "claimed", claimedAt: { lte: staleBefore } },
      select: { id: true },
    });
    let recoveredAny = false;
    for (const staleJob of staleClaimed) {
      const recovered = await db.publishJob.updateMany({
        where: { id: staleJob.id, status: "claimed", claimedAt: { lte: staleBefore } },
        data: { status: "pending", claimedAt: null, claimedBy: null, lastError: null },
      });
      recoveredAny = recoveredAny || recovered.count === 1;
    }

    const staleProcessing = await db.publishJob.findMany({
      where: { ...scope, status: "processing", claimedAt: { lte: staleBefore } },
      select: { id: true, postId: true },
    });
    for (const staleJob of staleProcessing) {
      const recovered = await db.$transaction(async (tx) => {
        const claimed = await tx.publishJob.updateMany({
          where: {
            id: staleJob.id,
            status: "processing",
            claimedAt: { lte: staleBefore },
          },
          data: {
            status: "requires_manual_check",
            claimedAt: null,
            claimedBy: null,
            lastError:
              "Задача зависла во время публикации. Внешний результат неизвестен — проверьте площадку вручную перед повтором.",
          },
        });
        if (claimed.count !== 1) return false;
        await tx.postTarget.updateMany({
          where: { postId: staleJob.postId, status: { in: ["publishing", "queued"] } },
          data: {
            status: "requires_manual_check",
            lastError:
              "Обработчик остановился во время отправки. Публикация могла пройти — проверьте площадку вручную.",
          },
        });
        const targets = await tx.postTarget.findMany({
          where: { postId: staleJob.postId },
          select: { status: true },
        });
        await tx.post.update({
          where: { id: staleJob.postId },
          data: { status: aggregatePostStatus(targets) },
        });
        return true;
      });
      recoveredAny = recoveredAny || recovered;
    }
    return recoveredAny;
  }

  async function releaseStalePublish(post: LoadedPost) {
    const staleBefore = new Date(now().getTime() - STALE_CLAIM_MS);
    const recovered = await parkStalePublishJobs({ postId: post.id }, staleBefore);
    if (!recovered) {
      return post;
    }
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

    const manualResendOnly = postHasPendingManualResend(post.targets);
    const manualBinding = manualResendOnly
      ? await loadManualResendVersionBinding(db, post.id, post.targets)
      : null;
    if (manualBinding) {
      assertManualResendVersionCurrent(post.versions, manualBinding.postVersionId);
    } else {
      await assertApprovedVersion(db, post);
    }

    const retryable = selectTargetsForEnqueue(post.targets);
    if (retryable.length === 0) {
      const allDone = post.targets.every((target) => target.status === "published" || target.status === "cancelled");
      throw new AccessError(
        400,
        allDone
          ? "Все цели уже опубликованы, повторная отправка запрещена."
          : "Нет целей, которые можно поставить в очередь. Успешные и неопределённые цели повторно не отправляются.",
      );
    }
    const key = manualBinding ? jobKey(post.id, manualBinding.postVersionId) : jobKey(post.id, version.id);

    const result = await db.$transaction(async (tx) => {
      if (manualBinding || manualResendOnly) {
        await lockPostById(tx, post.id);
      }
      const existing = await tx.publishJob.findUnique({ where: { idempotencyKey: key } });
      if (manualResendOnly && manualBinding) {
        const freshPost = await tx.post.findUnique({
          where: { id: post.id },
          include: { versions: { orderBy: { number: "desc" } } },
        });
        if (!freshPost) {
          throw new AccessError(404, "Публикация не найдена.");
        }
        assertManualResendVersionCurrent(freshPost.versions, manualBinding.postVersionId);
      }
      if (existing) {
        const locked = await lockPublishJobById(tx, existing.id);
        if (locked) {
          await runPublishJobLockHooks(tx, locked);
        }
        if (locked && isPublishJobBlockingManualAuthorize(locked)) {
          throw new AccessError(409, "Задача публикации сейчас обрабатывается. Повторите enqueue позже.");
        }
        if (manualResendOnly) {
          await promoteAuthorizedManualResendTargets(tx, post.id);
        }
      }
      if (manualResendOnly && !existing) {
        throw new AccessError(
          409,
          "Задача повторной отправки для разрешённой версии не найдена. Возможно, изменилось содержимое публикации.",
        );
      }
      if (existing && isActiveJob(existing.status) && !manualResendOnly) {
        return { job: existing, created: false as const, dispatch: existing.status === "pending" };
      }

      await tx.post.update({
        where: { id: post.id },
        data: { status: "queued" },
      });
      if (!manualResendOnly) {
        await tx.postTarget.updateMany({
          where: {
            postId: post.id,
            status: { in: [...enqueueableTargetStatuses] },
            OR: [{ lastError: null }, { NOT: { lastError: { startsWith: "manual_resend:" } } }],
          },
          data: { status: "queued", lastError: null },
        });
      }

      if (existing) {
        if (manualResendOnly) {
          await promoteAuthorizedManualResendTargets(tx, post.id);
        }
        const job = await tx.publishJob.update({
          where: { id: existing.id },
          data: {
            status: "pending",
            ...(manualResendOnly ? {} : { attemptCount: 0 }),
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

      if (manualResendOnly) {
        throw new AccessError(
          409,
          "Повторная отправка после unknown привязана к исходной версии. Создание новой задачи запрещено.",
        );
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

    async confirmManualVk(userId: string, workspaceId: string, postId: string) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const post = await loadBoundPost(workspaceId, postId);
      const target = post.targets.find((item) => item.platform === "vk");
      if (!target) {
        throw new AccessError(400, "У этой публикации нет цели ВКонтакте.");
      }
      const alreadyPublished = target.status === "published";
      if (
        !alreadyPublished &&
        target.status !== "requires_manual_check" &&
        !(target.status === "failed" && isVkManualPhoto(null, target.lastError))
      ) {
        throw new AccessError(
          400,
          "Отметить ручную выкладку можно, только если ВК ждал картинку и не ушёл на стену автоматически.",
        );
      }

      await db.$transaction(async (tx) => {
        if (!alreadyPublished) {
          await tx.postTarget.update({
            where: { id: target.id },
            data: {
              status: "published",
              externalId: target.externalId || "manual",
              lastError: null,
            },
          });
          await tx.auditLog.create({
            data: {
              action: "CONFIRM_MANUAL_VK",
              entityType: "post_target",
              entityId: target.id,
              actorId: userId,
              details: postId,
            },
          });
        }

        const updated = await tx.post.findUniqueOrThrow({
          where: { id: post.id },
          include: { targets: true },
        });
        const postStatus = aggregatePostStatus(updated.targets);
        await tx.post.update({
          where: { id: post.id },
          data: { status: postStatus },
        });
        const job = await tx.publishJob.findFirst({
          where: { postId: post.id },
          orderBy: { createdAt: "desc" },
        });
        if (job && (job.status === "requires_manual_check" || job.status === "failed")) {
          await tx.publishJob.update({
            where: { id: job.id },
            data: {
              status: postStatus === "published" ? "completed" : job.status,
              lastError: postStatus === "published" ? null : job.lastError,
            },
          });
        }
      });

      return loadBoundPost(workspaceId, postId);
    },

    async authorizeManualResend(
      userId: string,
      workspaceId: string,
      input: {
        targetId: string;
        publishAttemptId: string;
        checkedPlatformAbsence: boolean;
        acknowledgeDuplicateRisk: boolean;
      },
    ) {
      const membership = await access.requirePermission(userId, workspaceId, "post.update");
      if (membership.role !== "Owner" && membership.role !== "Admin") {
        throw new AccessError(403, "Разрешить повтор могут только Owner и Admin.");
      }
      if (!input.checkedPlatformAbsence || !input.acknowledgeDuplicateRisk) {
        throw new AccessError(400, "Нужно подтвердить проверку площадки и риск дубликата.");
      }

      const target = await db.postTarget.findUnique({
        where: { id: input.targetId },
        include: {
          post: { include: { project: true, targets: true, versions: { orderBy: { number: "desc" } } } },
        },
      });
      assertWorkspaceBound(workspaceId, target, "Цель публикации");
      assertActiveProject(workspaceId, target.post.project);

      const existingAuth = await db.auditLog.findFirst({
        where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: input.publishAttemptId },
      });
      if (existingAuth) {
        throw new AccessError(409, "Повтор для этой попытки уже разрешён.");
      }

      if (target.status === "published" || target.status === "cancelled") {
        throw new AccessError(409, "Цель уже завершена — повтор запрещён.");
      }
      if (target.status !== "requires_manual_check") {
        throw new AccessError(409, "Повтор разрешён только для цели с неопределённым результатом.");
      }
      if (isVkManualPhoto(null, target.lastError)) {
        throw new AccessError(400, "Для ручной выкладки ВК автоматический повтор недоступен.");
      }

      const attempt = await db.publishAttempt.findUnique({
        where: { id: input.publishAttemptId },
        include: { job: true },
      });
      if (!attempt || attempt.targetId !== target.id) {
        throw new AccessError(400, "Попытка публикации не найдена.");
      }
      if (attempt.platform !== target.platform) {
        throw new AccessError(400, "Попытка не соответствует площадке выбранной цели.");
      }
      if (attempt.job.workspaceId !== workspaceId || attempt.job.postId !== target.postId) {
        throw new AccessError(400, "Попытка не относится к этой публикации.");
      }
      if (attempt.kind !== "unknown") {
        throw new AccessError(400, "Повтор разрешён только после unknown-попытки.");
      }
      if (
        attempt.errorCode === TELEGRAM_PARTIAL_CODE ||
        attempt.errorCode === "vk_manual_photo" ||
        isVkManualPhoto(attempt.errorCode, attempt.errorMessage)
      ) {
        throw new AccessError(400, "Для этой ситуации автоматический повтор недоступен.");
      }

      const latestUnknown = await db.publishAttempt.findFirst({
        where: { targetId: target.id, kind: "unknown" },
        orderBy: [{ finishedAt: "desc" }, { attemptNumber: "desc" }],
      });
      if (!latestUnknown || latestUnknown.id !== attempt.id) {
        throw new AccessError(409, "Указана устаревшая попытка — есть более новая с неопределённым результатом.");
      }
      assertManualResendVersionCurrent(target.post.versions, attempt.job.postVersionId);

      const coordination = getPublishCoordination();
      const maxSerializeAttempts = 4;
      for (let serializeAttempt = 0; serializeAttempt < maxSerializeAttempts; serializeAttempt += 1) {
        try {
          const result = await db.$transaction(async (tx) => {
            if (coordination?.serializationFailureRemaining && coordination.serializationFailureRemaining > 0) {
              coordination.serializationFailureRemaining -= 1;
              const serialization = Object.assign(new Error("P2034 test"), { code: "P2034" });
              throw serialization;
            }
            await lockPostById(tx, target.postId);
            const locked = await lockPublishJobById(tx, attempt.jobId);
            if (!locked) {
              throw new AccessError(404, "Задача публикации не найдена.");
            }
            if (isPublishJobBlockingManualAuthorize(locked)) {
              throw new AccessError(409, "Задача публикации сейчас обрабатывается. Дождитесь завершения.");
            }

            const freshPost = await tx.post.findUnique({
              where: { id: target.postId },
              include: { versions: { orderBy: { number: "desc" } } },
            });
            if (!freshPost) {
              throw new AccessError(404, "Публикация не найдена.");
            }
            assertManualResendVersionCurrent(freshPost.versions, attempt.job.postVersionId);

            await runPublishJobLockHooks(tx, locked);

            const freshPostAfterHold = await tx.post.findUnique({
              where: { id: target.postId },
              include: { versions: { orderBy: { number: "desc" } } },
            });
            if (!freshPostAfterHold) {
              throw new AccessError(404, "Публикация не найдена.");
            }
            assertManualResendVersionCurrent(freshPostAfterHold.versions, attempt.job.postVersionId);

            const dupAudit = await tx.auditLog.findFirst({
              where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id },
            });
            if (dupAudit) {
              throw new AccessError(409, "Повтор для этой попытки уже разрешён.");
            }

            const moved = await tx.postTarget.updateMany({
              where: { id: target.id, status: "requires_manual_check" },
              data: {
                status: "requires_manual_check",
                lastError: manualResendPendingMarker(attempt.id),
              },
            });
            if (moved.count !== 1) {
              throw new AccessError(409, "Статус цели изменился. Обновите страницу.");
            }

            const jobId = locked.id;

            if (coordination?.failAuthorizeAuditLog) {
              throw new Error("Тестовый сбой записи аудита.");
            }

            const audit = await tx.auditLog.create({
              data: {
                action: AUTHORIZE_MANUAL_RESEND_ACTION,
                entityType: "publish_attempt",
                entityId: attempt.id,
                actorId: userId,
                details: JSON.stringify({
                  workspaceId,
                  postId: target.postId,
                  targetId: target.id,
                  platform: target.platform,
                  priorTargetStatus: "requires_manual_check",
                  publishAttemptId: attempt.id,
                  postVersionId: attempt.job.postVersionId,
                  explicitUserAcknowledgement: true,
                  jobId,
                  dispatchDeferred: true,
                }),
              },
            });

            const targets = await tx.postTarget.findMany({ where: { postId: target.postId } });
            await tx.post.update({
              where: { id: target.postId },
              data: { status: aggregatePostStatus(targets) },
            });

            return { jobId, auditId: audit.id, postId: target.postId, platform: target.platform };
          });
          return result;
        } catch (error) {
          if (isPrismaSerializationFailure(error) && serializeAttempt < maxSerializeAttempts - 1) {
            continue;
          }
          throw error;
        }
      }
      throw new AccessError(409, "Не удалось завершить разрешение из-за конкурентного доступа.");
    },

    async publishNow(userId: string, workspaceId: string, postId: string) {
      const membership = await access.requirePermission(userId, workspaceId, "post.update");
      if (membership.role !== "Owner" && membership.role !== "Admin") {
        throw new AccessError(403, "Опубликовать сразу могут Owner и Admin. Editor отправляет на согласование.");
      }
      await access.requirePermission(userId, workspaceId, "post.approve");

      const post = await releaseStalePublish(await loadBoundPost(workspaceId, postId));
      if (
        post.status === "requires_manual_check" ||
        post.targets.some((target) => target.status === "requires_manual_check")
      ) {
        throw new AccessError(
          409,
          "Неопределённый результат публикации на одной или нескольких площадках. Проверьте их вручную — повтор через «Опубликовать сейчас» заблокирован.",
        );
      }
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
          post: { status: "scheduled", project: { is: { archivedAt: null } } },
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
      const maxAttempts = 4;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const claimed = await db.$transaction(async (tx) => {
            const locked = await lockPublishJobById(tx, jobId);
            if (!locked || !isPublishJobClaimable(locked, at)) {
              return null;
            }
            await runPublishJobLockHooks(tx, locked);
            await tx.publishJob.update({
              where: { id: jobId },
              data: {
                status: "claimed",
                claimedAt: at,
                claimedBy: `${workerId}:${randomUUID()}`,
                attemptCount: { increment: 1 },
              },
            });
            return tx.publishJob.findUnique({ where: { id: jobId }, include: jobInclude });
          });
          return claimed;
        } catch (error) {
          if (isPrismaSerializationFailure(error) && attempt < maxAttempts - 1) {
            continue;
          }
          throw error;
        }
      }
      return null;
    },

    async processJob(jobId: string, workerId: string, at = now()) {
      const claimed = await this.claim(jobId, workerId, at);
      if (!claimed) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }

      const claimToken = claimed.claimedBy;
      if (!claimToken) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }
      let heartbeatInFlight = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      const renewClaim = async () => {
        const renewed = await db.publishJob.updateMany({
          where: { id: jobId, status: "processing", claimedBy: claimToken },
          data: { claimedAt: now() },
        });
        return renewed.count === 1;
      };

      try {
      const enteredProcessing = await db.$transaction(async (tx) => {
        const updated = await tx.publishJob.updateMany({
          where: { id: jobId, status: "claimed", claimedBy: claimToken },
          data: { status: "processing", claimedAt: now() },
        });
        if (updated.count !== 1) return false;
        await tx.post.update({ where: { id: claimed.postId }, data: { status: "publishing" } });
        return true;
      });
      if (!enteredProcessing) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }
      heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight) return;
        heartbeatInFlight = true;
        void renewClaim().catch(() => false).finally(() => {
          heartbeatInFlight = false;
        });
      }, leaseHeartbeatMs);
      heartbeatTimer.unref?.();

      const archivedBeforeSend = await stopArchivedProjectJob(jobId, claimToken);
      if (archivedBeforeSend === "lost_lease") {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }
      if (archivedBeforeSend === "stopped") {
        return {
          skipped: false as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }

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
          await db.post.update({ where: { id: claimed.postId }, data: { status: "failed" } });
        }
        return {
          skipped: false as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }

      const attemptNumber = claimed.attemptCount;
      const liveTargets = await db.postTarget.findMany({
        where: { postId: claimed.postId },
        select: { id: true, status: true, lastError: true, platform: true, externalId: true },
      });
      const eligible = await resolveProcessEligibleTargets(
        db,
        liveTargets,
        claimed.attempts,
        attemptNumber,
      );

      for (const target of eligible) {
        const archivedBeforeTarget = await stopArchivedProjectJob(jobId, claimToken);
        if (archivedBeforeTarget === "lost_lease") {
          return {
            skipped: true as const,
            job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
          };
        }
        if (archivedBeforeTarget === "stopped") break;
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
        const archivedAfterTarget = await stopArchivedProjectJob(jobId, claimToken);
        if (archivedAfterTarget === "lost_lease") {
          return {
            skipped: true as const,
            job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
          };
        }
        if (archivedAfterTarget === "stopped") break;
        if (!(await renewClaim())) {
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
              jobId_targetId_attemptNumber: { jobId, targetId: target.id, attemptNumber },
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

      const skipTemporaryAutoRetry = postHasPendingManualResend(post.targets);
      const temporaryIds = skipTemporaryAutoRetry
        ? []
        : post.targets
            .filter(
              (target) => target.status === "failed" && lastAttempt(attempts, target.id)?.kind === "temporary_failure",
            )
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
        // Retry targets and queue dispatch are finalized after the fenced job transition.
      } else if (hasUnknown) {
        jobStatus = "requires_manual_check";
        const vkManual = post.targets.find(
          (target) => target.platform === "vk" && target.status === "requires_manual_check" && isVkManualPhoto(null, target.lastError),
        );
        lastError = vkManual
          ? "Telegram мог выйти по расписанию. ВКонтакте: скачайте картинку и выложите пост вручную. Повтор на стену не отправляем."
          : "Неопределённый результат публикации. Повторная отправка заблокирована.";
      } else {
        jobStatus = "failed";
        lastError = post.targets
          .filter((target) => target.lastError && target.status !== "cancelled")
          .map((target) => `${target.platform}: ${target.lastError}`)
          .join("; ");
      }

      const finalized = await db.$transaction(async (tx) => {
        const updated = await tx.publishJob.updateMany({
          where: { id: jobId, status: "processing", claimedBy: claimToken },
          data: {
            status: jobStatus,
            nextAttemptAt,
            lastError,
            claimedAt: null,
            claimedBy: null,
          },
        });
        if (updated.count !== 1) return false;
        if (jobStatus === "pending" && temporaryIds.length > 0) {
          await tx.postTarget.updateMany({
            where: { id: { in: temporaryIds }, status: "failed" },
            data: { status: "queued" },
          });
        }
        await tx.post.update({
          where: { id: post.id },
          data: {
            status: jobStatus === "completed" ? "published" : jobStatus === "pending" ? "queued" : postStatus,
          },
        });
        return true;
      });
      if (!finalized) {
        return {
          skipped: true as const,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      }

      if (jobStatus === "pending") {
        try {
          await queue.addPublishJob(jobId, nextBackoffMs(claimed.attemptCount, backoff));
        } catch (error) {
          const queueError = error instanceof AccessError ? error.message : "Диспетчер очереди недоступен.";
          await db.publishJob.updateMany({
            where: { id: jobId, status: "pending", claimedBy: null },
            data: { lastError: `${lastError ?? ""} ${queueError}`.trim() },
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
        const recovered = await db.$transaction(async (tx) => {
          const targets = await tx.postTarget.findMany({ where: { postId: claimed.postId } });
          const hasInFlight = targets.some((target) => target.status === "publishing");
          const updatedJob = await tx.publishJob.updateMany({
            where: { id: jobId, status: "processing", claimedBy: claimToken },
            data: {
              status: hasInFlight ? "requires_manual_check" : "failed",
              claimedAt: null,
              claimedBy: null,
              lastError: message,
            },
          });
          if (updatedJob.count !== 1) return false;
          if (hasInFlight) {
            await tx.postTarget.updateMany({
              where: { postId: claimed.postId, status: "publishing" },
              data: { status: "requires_manual_check", lastError: message },
            });
          }
          const updatedTargets = await tx.postTarget.findMany({
            where: { postId: claimed.postId },
            select: { status: true },
          });
          await tx.post.update({
            where: { id: claimed.postId },
            data: {
              status: hasInFlight ? "requires_manual_check" : aggregatePostStatus(updatedTargets),
            },
          });
          return true;
        });
        return {
          skipped: !recovered,
          job: await db.publishJob.findUnique({ where: { id: jobId }, include: jobInclude }),
        };
      } finally {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
      }
    },

    async processDueJobs(workerId: string, at = now(), workspaceId?: string) {
      const staleBefore = new Date(at.getTime() - STALE_CLAIM_MS);
      await parkStalePublishJobs({ workspaceId }, staleBefore);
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
