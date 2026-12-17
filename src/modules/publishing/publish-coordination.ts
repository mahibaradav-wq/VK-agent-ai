/** Test-only hooks for concurrency tests (barriers between lock and mutation). */
export type PublishCoordination = {
  pauseAfterPublishJobLock?: () => Promise<void>;
  /** When set, authorizeManualResend fails audit insert (transaction must roll back). */
  failAuthorizeAuditLog?: boolean;
};

let coordination: PublishCoordination | undefined;

export function setPublishCoordination(hooks: PublishCoordination | undefined) {
  coordination = hooks;
}

export function getPublishCoordination() {
  return coordination;
}