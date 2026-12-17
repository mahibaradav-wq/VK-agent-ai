export const MANUAL_RESEND_MARKER_PREFIX = "manual_resend:";

export function manualResendAttemptId(lastError: string | null | undefined): string | null {
  if (!lastError?.startsWith(MANUAL_RESEND_MARKER_PREFIX)) {
    return null;
  }
  const attemptId = lastError.slice(MANUAL_RESEND_MARKER_PREFIX.length);
  return attemptId.length > 0 ? attemptId : null;
}

export function isManualResendQueuedTarget(target: { status: string; lastError: string | null }) {
  return target.status === "queued" && manualResendAttemptId(target.lastError) !== null;
}

export function manualResendMarker(attemptId: string) {
  return `${MANUAL_RESEND_MARKER_PREFIX}${attemptId}`;
}

const enqueueableTargetStatuses = ["approved", "scheduled", "failed", "queued"] as const;

export type PublishTargetRow = { id: string; status: string; lastError: string | null };

/** When manual resend is authorized, only those targets may enter the queue for this post. */
export function selectTargetsForEnqueue(targets: PublishTargetRow[]) {
  const manual = targets.filter(isManualResendQueuedTarget);
  if (manual.length > 0) {
    return manual;
  }
  return targets.filter((target) =>
    enqueueableTargetStatuses.includes(target.status as (typeof enqueueableTargetStatuses)[number]),
  );
}

export function postHasPendingManualResend(targets: PublishTargetRow[]) {
  return targets.some(isManualResendQueuedTarget);
}