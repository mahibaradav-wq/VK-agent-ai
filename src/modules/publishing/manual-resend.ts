import type { PrismaClient } from "@prisma/client";

import { AccessError } from "@/modules/access/permissions";

export const MANUAL_RESEND_MARKER_PREFIX = "manual_resend:";
export const MANUAL_RESEND_PENDING_PREFIX = "manual_resend_pending:";

export const MANUAL_RESEND_VERSION_MISMATCH =
  "Содержимое публикации изменилось после неопределённого результата. Повтор разрешён только для той версии, при отправке которой возник неопределённый исход.";

export function manualResendAttemptId(lastError: string | null | undefined): string | null {
  if (!lastError?.startsWith(MANUAL_RESEND_MARKER_PREFIX)) {
    return null;
  }
  const attemptId = lastError.slice(MANUAL_RESEND_MARKER_PREFIX.length);
  return attemptId.length > 0 ? attemptId : null;
}

export function manualResendPendingAttemptId(lastError: string | null | undefined): string | null {
  if (!lastError?.startsWith(MANUAL_RESEND_PENDING_PREFIX)) {
    return null;
  }
  const attemptId = lastError.slice(MANUAL_RESEND_PENDING_PREFIX.length);
  return attemptId.length > 0 ? attemptId : null;
}

export function isManualResendQueuedTarget(target: { status: string; lastError: string | null }) {
  return target.status === "queued" && manualResendAttemptId(target.lastError) !== null;
}

export function isManualResendPendingTarget(target: { status: string; lastError: string | null }) {
  return target.status === "requires_manual_check" && manualResendPendingAttemptId(target.lastError) !== null;
}

export function manualResendMarker(attemptId: string) {
  return `${MANUAL_RESEND_MARKER_PREFIX}${attemptId}`;
}

export function manualResendPendingMarker(attemptId: string) {
  return `${MANUAL_RESEND_PENDING_PREFIX}${attemptId}`;
}

const enqueueableTargetStatuses = ["approved", "scheduled", "failed", "queued"] as const;

export type PublishTargetRow = { id: string; status: string; lastError: string | null };

/** Authorized manual resend waiting for enqueue or already queued for worker. */
export function selectTargetsForEnqueue(targets: PublishTargetRow[]) {
  const manualQueued = targets.filter(isManualResendQueuedTarget);
  if (manualQueued.length > 0) {
    return manualQueued;
  }
  const manualPending = targets.filter(isManualResendPendingTarget);
  if (manualPending.length > 0) {
    return manualPending;
  }
  return targets.filter((target) =>
    enqueueableTargetStatuses.includes(target.status as (typeof enqueueableTargetStatuses)[number]),
  );
}

export function postHasPendingManualResend(targets: PublishTargetRow[]) {
  return targets.some(isManualResendQueuedTarget) || targets.some(isManualResendPendingTarget);
}

export function postHasManualResendQueuedForWorker(targets: PublishTargetRow[]) {
  return targets.some(isManualResendQueuedTarget);
}

const activeManualResendJobStatuses = ["pending", "claimed", "processing"] as const;

/** Show «Поставить в очередь» for manual resend: pending marker, or queued target while job is not already running. */
export function postManualResendNeedsEnqueue(
  targets: PublishTargetRow[],
  job: { status: string } | null,
) {
  if (targets.some(isManualResendPendingTarget)) {
    return true;
  }
  if (!targets.some(isManualResendQueuedTarget)) {
    return false;
  }
  if (!job) {
    return true;
  }
  return !activeManualResendJobStatuses.includes(
    job.status as (typeof activeManualResendJobStatuses)[number],
  );
}

export function activePostVersion(versions: Array<{ id: string; supersededAt: Date | null }>) {
  return versions.find((version) => !version.supersededAt) ?? versions[0] ?? null;
}

export function manualResendAttemptIdsFromTargets(targets: PublishTargetRow[]) {
  const ids = new Set<string>();
  for (const target of targets) {
    const queued = manualResendAttemptId(target.lastError);
    const pending = manualResendPendingAttemptId(target.lastError);
    if (queued) {
      ids.add(queued);
    }
    if (pending) {
      ids.add(pending);
    }
  }
  return [...ids];
}

export async function loadManualResendVersionBinding(
  db: Pick<PrismaClient, "publishAttempt">,
  postId: string,
  targets: PublishTargetRow[],
) {
  const attemptIds = manualResendAttemptIdsFromTargets(targets);
  if (attemptIds.length === 0) {
    throw new AccessError(400, "Нет целей с разрешённым повтором.");
  }
  const attempts = await db.publishAttempt.findMany({
    where: { id: { in: attemptIds } },
    include: { job: { select: { id: true, postId: true, postVersionId: true } } },
  });
  if (attempts.length !== attemptIds.length) {
    throw new AccessError(409, "Попытка повторной отправки не найдена.");
  }
  const versionIds = new Set(attempts.map((attempt) => attempt.job.postVersionId));
  const jobIds = new Set(attempts.map((attempt) => attempt.job.id));
  if (versionIds.size !== 1 || jobIds.size !== 1) {
    throw new AccessError(409, "Разрешённые повторы относятся к разным версиям публикации.");
  }
  const jobId = [...jobIds][0]!;
  const postVersionId = [...versionIds][0]!;
  if (attempts.some((attempt) => attempt.job.postId !== postId)) {
    throw new AccessError(409, "Попытка не относится к этой публикации.");
  }
  return { jobId, postVersionId };
}

export function assertManualResendVersionCurrent(
  versions: Array<{ id: string; supersededAt: Date | null }>,
  expectedVersionId: string,
) {
  const current = activePostVersion(versions);
  if (!current || current.id !== expectedVersionId) {
    throw new AccessError(409, MANUAL_RESEND_VERSION_MISMATCH);
  }
}