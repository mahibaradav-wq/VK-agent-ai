export const MANUAL_RESEND_MARKER_PREFIX = "manual_resend:";
export const MANUAL_RESEND_PENDING_PREFIX = "manual_resend_pending:";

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