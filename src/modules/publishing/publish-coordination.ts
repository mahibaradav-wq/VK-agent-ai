import type { LockedPublishJobRow } from "@/modules/publishing/publish-job-lock";

/** Test-only hooks for concurrency tests (barriers between lock and mutation). */
export type PublishCoordination = {
  /** Immediately before SELECT … FOR UPDATE on PublishJob (waiter signals here). */
  beforePublishJobLockAcquire?: () => Promise<void>;
  /** After FOR UPDATE succeeds (holder records pid / optional hold). */
  onPublishJobLocked?: (job: LockedPublishJobRow) => Promise<void>;
  /** @deprecated use onPublishJobLocked */
  afterPublishJobLock?: (job: LockedPublishJobRow) => Promise<void>;
  pauseAfterPublishJobLock?: () => Promise<void>;
  /** When set, authorizeManualResend fails audit insert (transaction must roll back). */
  failAuthorizeAuditLog?: boolean;
  /** Test-only: holder backend pid after lock. */
  holderBackendPid?: number;
  /** Test-only: throw Prisma P2034 this many times at authorize transaction entry. */
  serializationFailureRemaining?: number;
};

/** Deterministic test gate — no setTimeout ordering guesses. */
export function createPublishConcurrencyGate() {
  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });
  let resolveArrived!: () => void;
  const arrived = new Promise<void>((resolve) => {
    resolveArrived = resolve;
  });
  return {
    waitArrived: () => arrived,
    signalArrived: () => resolveArrived(),
    hold,
    release: () => releaseHold(),
  };
}

let coordination: PublishCoordination | undefined;

export function setPublishCoordination(hooks: PublishCoordination | undefined) {
  coordination = hooks;
}

export function getPublishCoordination() {
  return coordination;
}