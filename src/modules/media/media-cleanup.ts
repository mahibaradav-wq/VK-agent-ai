import { randomUUID } from "node:crypto";

import type { Prisma, PrismaClient } from "@prisma/client";

import type { StorageDriver } from "@/server/storage/types";
import { AccessError } from "@/modules/access/permissions";
import { S3_DELETE_REQUEST_TIMEOUT_MS } from "@/server/storage/s3-storage";

// Status transitions (stored as TEXT, see migration 20261207120000_add_media_cleanup_job):
//   pending    -> processing                       (claim; only when leaseUntil is unset or due)
//   processing -> processing                       (reclaim after the lease expired; not when lastError
//                                                    marks upload_reported_driver_mismatch)
//   processing -> completed | cancelled | pending | manual_review  (only by the current leaseOwner)
// completed, cancelled, and manual_review are terminal for automatic workers.
export const MEDIA_CLEANUP_STATUS = {
  pending: "pending",
  processing: "processing",
  completed: "completed",
  cancelled: "cancelled",
  manual_review: "manual_review",
} as const;

export const UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX = "upload_reported_driver_mismatch";

export const MEDIA_CLEANUP_JOB_ADVISORY_NAMESPACE = 0x4d434a;
const MEDIA_CLEANUP_ORPHAN_ADVISORY_NAMESPACE = 0x4d434f;

type MediaCleanupDb = PrismaClient | Prisma.TransactionClient;

async function lockMediaCleanupJobForTransaction(tx: Prisma.TransactionClient, jobId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${MEDIA_CLEANUP_JOB_ADVISORY_NAMESPACE}::int, hashtext(${jobId}))`;
}

/** Short DB mutations (tag mismatch, quarantine) serialized per job via transaction-scoped advisory lock. */
async function withMediaCleanupJobStateMutation<T>(
  db: PrismaClient,
  jobId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await lockMediaCleanupJobForTransaction(tx, jobId);
    return fn(tx);
  });
}

/**
 * External delete holds a session advisory lock on the same Prisma transaction connection from
 * authorize through storage.delete and completion, so upload mismatch cannot interleave.
 * The transaction stays open during storage.delete (idle-in-transaction); timeout matches
 * cleanupExternalDeleteLeaseMs so the pool slot is bounded.
 */
async function withMediaCleanupJobExternalDeleteCoordination<T>(
  db: PrismaClient,
  jobId: string,
  storage: StorageDriver,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  const timeoutMs = cleanupExternalDeleteLeaseMs(storage) + 15_000;
  return db.$transaction(
    async (tx) => {
      const lockNamespace = MEDIA_CLEANUP_JOB_ADVISORY_NAMESPACE;
      await tx.$executeRaw`SELECT pg_advisory_lock(${lockNamespace}::int, hashtext(${jobId}))`;
      try {
        return await fn(tx);
      } finally {
        await tx.$executeRaw`SELECT pg_advisory_unlock(${lockNamespace}::int, hashtext(${jobId}))`;
      }
    },
    { maxWait: 15_000, timeout: timeoutMs },
  );
}

/** Test hook: session coordination lock must not leak after worker operations. */
export async function isMediaCleanupJobCoordinationLockAvailable(db: PrismaClient, jobId: string) {
  const rows = await db.$queryRaw<{ acquired: boolean }[]>`
    SELECT pg_try_advisory_lock(${MEDIA_CLEANUP_JOB_ADVISORY_NAMESPACE}::int, hashtext(${jobId})) AS acquired`;
  const acquired = rows[0]?.acquired === true;
  if (acquired) {
    await db.$executeRaw`SELECT pg_advisory_unlock(${MEDIA_CLEANUP_JOB_ADVISORY_NAMESPACE}::int, hashtext(${jobId}))`;
  }
  return acquired;
}

function orphanCleanupAdvisoryKey(workspaceId: string, storageKey: string) {
  return `${workspaceId}:${storageKey}`;
}

export function hasUploadDriverMismatchMarker(lastError: string | null | undefined) {
  return Boolean(lastError?.startsWith(UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX));
}

export const CLEANUP_MAX_ATTEMPTS = 20;
export const CLEANUP_LEASE_MS = 60_000;
const CLEANUP_S3_DELETE_LEASE_BUFFER_MS = 5_000;

/** Lease extension while storage.delete runs (must cover S3 HTTP requestTimeout). */
export function cleanupExternalDeleteLeaseMs(storage: StorageDriver) {
  if (storage.driver === "s3") {
    return S3_DELETE_REQUEST_TIMEOUT_MS + CLEANUP_S3_DELETE_LEASE_BUFFER_MS;
  }
  return CLEANUP_LEASE_MS;
}

export async function renewMediaCleanupProcessingLease(
  db: MediaCleanupDb,
  jobId: string,
  leaseOwner: string,
  leaseMs: number,
) {
  const renewed = await db.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: { leaseUntil: new Date(Date.now() + leaseMs) },
  });
  return renewed.count === 1;
}
// An upload holds its reservation while the object is being written. Recovery may only take
// the job over after this, so it must exceed the slowest realistic storage.put.
export const UPLOAD_RESERVATION_MS = 15 * 60_000;
export const UPLOAD_RESERVATION_HEARTBEAT_MS = 60_000;
/** Upper bound for renew headroom on long production leases. */
export const UPLOAD_RESERVATION_LEASE_HEADROOM_MS = 5_000;

export function uploadReservationLeaseHeadroomMs(leaseMs: number) {
  const proportional = Math.floor(leaseMs / 4);
  return Math.min(UPLOAD_RESERVATION_LEASE_HEADROOM_MS, Math.max(proportional, 50));
}

export function configuredUploadReservationLeaseMs() {
  const parsed = Number(process.env.UPLOAD_RESERVATION_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : UPLOAD_RESERVATION_MS;
}

export function clampUploadReservationHeartbeatIntervalMs(leaseMs: number, requestedMs: number) {
  if (requestedMs <= 0) {
    return 0;
  }
  const headroom = uploadReservationLeaseHeadroomMs(leaseMs);
  const maxInterval = leaseMs - headroom;
  if (maxInterval <= 0) {
    throw new Error(
      `UPLOAD_RESERVATION_MS (${leaseMs}) is too short for upload reservation heartbeat (need > ${headroom}ms headroom)`,
    );
  }
  if (requestedMs >= maxInterval) {
    const fallback = Math.min(UPLOAD_RESERVATION_HEARTBEAT_MS, Math.floor(maxInterval / 2));
    return Math.max(1, fallback);
  }
  return requestedMs;
}

/** Resolved heartbeat interval for a lease window; 0 only when MEDIA_UPLOAD_RESERVATION_HEARTBEAT=0. */
export function configuredUploadReservationHeartbeatMs(leaseMs: number = configuredUploadReservationLeaseMs()) {
  if (process.env.MEDIA_UPLOAD_RESERVATION_HEARTBEAT === "0") {
    return 0;
  }
  const parsed = Number(process.env.UPLOAD_RESERVATION_HEARTBEAT_MS);
  const requested =
    Number.isFinite(parsed) && parsed > 0 ? parsed : UPLOAD_RESERVATION_HEARTBEAT_MS;
  return clampUploadReservationHeartbeatIntervalMs(leaseMs, requested);
}

export async function renewUploadReservationLease(
  db: PrismaClient,
  jobId: string,
  leaseOwner: string,
  leaseMs: number = UPLOAD_RESERVATION_MS,
) {
  const renewed = await db.mediaCleanupJob.updateMany({
    where: {
      id: jobId,
      leaseOwner,
      status: MEDIA_CLEANUP_STATUS.processing,
    },
    data: {
      leaseUntil: new Date(Date.now() + leaseMs),
    },
  });
  return renewed.count === 1;
}

export type UploadReservationHeartbeat = {
  leaseHeld: () => boolean;
  stop: () => Promise<{ leaseHeld: boolean }>;
};

export type UploadReservationHeartbeatOptions = {
  intervalMs?: number;
  leaseMs?: number;
  renew?: (
    db: PrismaClient,
    jobId: string,
    leaseOwner: string,
    leaseMs: number,
  ) => Promise<boolean>;
};

export function startUploadReservationLeaseHeartbeat(
  db: PrismaClient,
  jobId: string,
  leaseOwner: string,
  options: UploadReservationHeartbeatOptions = {},
): UploadReservationHeartbeat {
  const leaseMs = options.leaseMs ?? configuredUploadReservationLeaseMs();
  const requestedInterval = options.intervalMs ?? configuredUploadReservationHeartbeatMs(leaseMs);
  const intervalMs =
    requestedInterval > 0 ? clampUploadReservationHeartbeatIntervalMs(leaseMs, requestedInterval) : 0;
  const renew = options.renew ?? renewUploadReservationLease;

  const disabledHeartbeat: UploadReservationHeartbeat = {
    leaseHeld: () => true,
    stop: async () => ({ leaseHeld: true }),
  };

  if (intervalMs <= 0) {
    return disabledHeartbeat;
  }

  let stopped = false;
  let stopCompleted = false;
  let leaseHeld = true;
  let finalLeaseHeld = true;
  let inFlight: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const markLeaseLost = () => {
    leaseHeld = false;
  };

  const runRenew = async () => {
    if (stopped || !leaseHeld) {
      return;
    }
    const renewRun = (async () => {
      try {
        const ok = await renew(db, jobId, leaseOwner, leaseMs);
        if (!ok) {
          markLeaseLost();
        }
      } catch {
        markLeaseLost();
      }
    })();
    inFlight = renewRun;
    try {
      await renewRun;
    } finally {
      if (inFlight === renewRun) {
        inFlight = null;
      }
    }
  };

  const scheduleTick = () => {
    if (stopped || !leaseHeld) {
      return;
    }
    timer = setTimeout(() => {
      void runRenew().finally(() => {
        if (!stopped && leaseHeld) {
          scheduleTick();
        }
      });
    }, intervalMs);
    if (timer && typeof timer === "object" && "unref" in timer) {
      (timer as NodeJS.Timeout).unref();
    }
  };

  scheduleTick();

  const stop = async (): Promise<{ leaseHeld: boolean }> => {
    if (stopCompleted) {
      return { leaseHeld: finalLeaseHeld };
    }
    stopped = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (inFlight) {
      await inFlight.catch(() => undefined);
    }
    finalLeaseHeld = leaseHeld;
    stopCompleted = true;
    return { leaseHeld: finalLeaseHeld };
  };

  return {
    leaseHeld: () => leaseHeld,
    stop,
  };
}
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 60 * 60_000;
const RECOVERY_BATCH = 50;

export type MediaCleanupInput = {
  workspaceId: string;
  mediaAssetId?: string;
  storageKey: string;
  storageDriver: string;
};

export type MediaCleanupResult =
  | { state: "completed" }
  | {
      state: "cancelled";
      reason:
        | "media_in_use"
        | "media_asset_mismatch"
        | "storage_key_in_use"
        | "max_attempts_exceeded"
        | "storage_driver_mismatch"
        | "storage_delete_unavailable"
        | "upload_driver_mismatch_tagged";
    }
  | { state: "pending"; reason: string; error?: unknown }
  | { state: "busy" }
  | { state: "deferred" }
  | { state: "already_done"; status: "completed" | "cancelled" | "manual_review" }
  | { state: "not_found" }
  | { state: "lease_lost" };

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error ?? "unknown cleanup error")).slice(0, 500);
}

function retryDelayMs(attempts: number) {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
}

export async function findActiveMediaCleanupJobForStorageKey(
  db: PrismaClient,
  workspaceId: string,
  storageKey: string,
) {
  return db.mediaCleanupJob.findFirst({
    where: {
      workspaceId,
      storageKey,
      status: { in: [MEDIA_CLEANUP_STATUS.pending, MEDIA_CLEANUP_STATUS.processing] },
    },
    orderBy: { createdAt: "desc" },
  });
}

export async function enqueueOrphanObjectCleanup(db: PrismaClient, input: MediaCleanupInput) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${MEDIA_CLEANUP_ORPHAN_ADVISORY_NAMESPACE}::int, hashtext(${orphanCleanupAdvisoryKey(input.workspaceId, input.storageKey)}))`;
    const existing = await tx.mediaCleanupJob.findFirst({
      where: {
        workspaceId: input.workspaceId,
        storageKey: input.storageKey,
        status: { in: [MEDIA_CLEANUP_STATUS.pending, MEDIA_CLEANUP_STATUS.processing] },
      },
      orderBy: { createdAt: "desc" },
    });
    if (existing) {
      return existing;
    }
    return tx.mediaCleanupJob.create({
      data: {
        workspaceId: input.workspaceId,
        mediaAssetId: input.mediaAssetId,
        storageKey: input.storageKey,
        storageDriver: input.storageDriver,
        status: MEDIA_CLEANUP_STATUS.pending,
        storageDeleted: false,
        attempts: 0,
        deleteFence: 0,
      },
    });
  });
}

export async function enqueueMediaCleanup(db: PrismaClient, input: MediaCleanupInput) {
  return db.mediaCleanupJob.create({
    data: {
      workspaceId: input.workspaceId,
      mediaAssetId: input.mediaAssetId,
      storageKey: input.storageKey,
      storageDriver: input.storageDriver,
      status: MEDIA_CLEANUP_STATUS.pending,
      storageDeleted: false,
      attempts: 0,
    },
  });
}

// Written before storage.put so that a crash or DB failure after the object lands can never
// lose the fact that it has to be deleted. The uploader releases it by deleting the row in the
// same transaction that creates the MediaAsset.
export async function reserveMediaCleanup(
  db: PrismaClient,
  input: Omit<MediaCleanupInput, "mediaAssetId"> & { leaseOwner: string; leaseMs?: number },
) {
  const now = new Date();
  return db.mediaCleanupJob.create({
    data: {
      workspaceId: input.workspaceId,
      storageKey: input.storageKey,
      storageDriver: input.storageDriver,
      status: MEDIA_CLEANUP_STATUS.processing,
      leaseOwner: input.leaseOwner,
      processingAt: now,
      leaseUntil: new Date(now.getTime() + (input.leaseMs ?? configuredUploadReservationLeaseMs())),
      storageDeleted: false,
      attempts: 0,
    },
  });
}

export async function releaseMediaCleanup(
  db: PrismaClient,
  jobId: string,
  leaseOwner: string,
  error: unknown,
  retryDelay = 0,
) {
  const released = await db.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: {
      status: MEDIA_CLEANUP_STATUS.pending,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: new Date(Date.now() + retryDelay),
      lastError: errorText(error),
    },
  });
  return released.count === 1;
}

export type ResolveDriverMismatchOutcome = "cancelled" | "quarantined" | "deferred";

export async function tagUploadDriverMismatchOnReservation(
  db: PrismaClient,
  jobId: string,
  reason: string,
) {
  const baseReason = reason.slice(0, 400);
  await withMediaCleanupJobStateMutation(db, jobId, async (tx) => {
    await tx.mediaCleanupJob.updateMany({
      where: { id: jobId, status: MEDIA_CLEANUP_STATUS.processing },
      data: {
        lastError: baseReason,
        deleteFence: { increment: 1 },
      },
    });
  });
}

export async function resolveDriverMismatchUploadReservation(
  db: PrismaClient,
  jobId: string,
  uploadLeaseOwner: string,
  reason: string,
): Promise<ResolveDriverMismatchOutcome> {
  const now = new Date();
  const baseReason = reason.slice(0, 400);

  await tagUploadDriverMismatchOnReservation(db, jobId, baseReason);

  const cancelled = await db.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner: uploadLeaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: {
      status: MEDIA_CLEANUP_STATUS.cancelled,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      lastError: baseReason,
      storageDeleted: false,
    },
  });
  if (cancelled.count === 1) return "cancelled";

  const quarantineReason = `${baseReason}:cancel_failed:lease_lost`.slice(0, 500);
  const quarantined = await withMediaCleanupJobStateMutation(db, jobId, async (tx) =>
    tx.mediaCleanupJob.updateMany({
      where: {
        id: jobId,
        status: MEDIA_CLEANUP_STATUS.processing,
        OR: [
          { leaseOwner: uploadLeaseOwner },
          { leaseUntil: null },
          { leaseUntil: { lte: now } },
        ],
      },
      data: {
        status: MEDIA_CLEANUP_STATUS.manual_review,
        leaseOwner: null,
        processingAt: null,
        leaseUntil: null,
        lastError: quarantineReason,
        storageDeleted: false,
        deleteFence: { increment: 1 },
      },
    }),
  );
  if (quarantined.count === 1) return "quarantined";

  return "deferred";
}

export async function sweepDriverMismatchQuarantineCandidates(db: PrismaClient) {
  const now = new Date();
  await db.mediaCleanupJob.updateMany({
    where: {
      status: MEDIA_CLEANUP_STATUS.processing,
      leaseUntil: { lte: now },
      lastError: { startsWith: UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX },
    },
    data: {
      status: MEDIA_CLEANUP_STATUS.manual_review,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      storageDeleted: false,
      deleteFence: { increment: 1 },
    },
  });
}

async function releaseQuietly(db: PrismaClient, jobId: string, leaseOwner: string, error: unknown, attempts: number) {
  // If even this write fails the job stays "processing" with an expiring lease and is picked up
  // by recovery, so the original failure is what the caller should see.
  await releaseMediaCleanup(db, jobId, leaseOwner, error, retryDelayMs(attempts)).catch(() => false);
}

function processingClaimableWithoutDriverMismatchMarker() {
  return {
    OR: [
      { lastError: null },
      { NOT: { lastError: { startsWith: UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX } } },
    ],
  } satisfies Prisma.MediaCleanupJobWhereInput;
}

async function claim(db: PrismaClient, jobId: string, leaseOwner: string) {
  const now = new Date();
  const processingClaimable = processingClaimableWithoutDriverMismatchMarker();
  const claimed = await db.mediaCleanupJob.updateMany({
    where: {
      id: jobId,
      OR: [
        { status: MEDIA_CLEANUP_STATUS.pending, leaseUntil: null },
        { status: MEDIA_CLEANUP_STATUS.pending, leaseUntil: { lte: now } },
        { status: MEDIA_CLEANUP_STATUS.processing, leaseUntil: null, ...processingClaimable },
        { status: MEDIA_CLEANUP_STATUS.processing, leaseUntil: { lte: now }, ...processingClaimable },
      ],
    },
    data: {
      status: MEDIA_CLEANUP_STATUS.processing,
      leaseOwner,
      processingAt: now,
      leaseUntil: new Date(now.getTime() + CLEANUP_LEASE_MS),
      attempts: { increment: 1 },
    },
  });
  return claimed.count === 1;
}

async function unclaimedState(db: PrismaClient, jobId: string): Promise<MediaCleanupResult> {
  const job = await db.mediaCleanupJob.findUnique({ where: { id: jobId }, select: { status: true } });
  if (!job) return { state: "not_found" };
  if (
    job.status === MEDIA_CLEANUP_STATUS.completed ||
    job.status === MEDIA_CLEANUP_STATUS.cancelled ||
    job.status === MEDIA_CLEANUP_STATUS.manual_review
  ) {
    return {
      state: "already_done",
      status: job.status as "completed" | "cancelled" | "manual_review",
    };
  }
  return job.status === MEDIA_CLEANUP_STATUS.processing ? { state: "busy" } : { state: "deferred" };
}

type DbPhase =
  | { outcome: "delete_object"; deleteFence: number }
  | {
      outcome: "cancelled";
      reason: "media_in_use" | "media_asset_mismatch" | "storage_key_in_use" | "upload_driver_mismatch_tagged";
    }
  | { outcome: "lease_lost" };

async function authorizeExternalStorageDeleteOn(
  db: MediaCleanupDb,
  jobId: string,
  leaseOwner: string,
  storageDriver: string,
  deleteFence: number,
) {
  const authorized = await db.mediaCleanupJob.updateMany({
    where: {
      id: jobId,
      leaseOwner,
      status: MEDIA_CLEANUP_STATUS.processing,
      storageDriver,
      deleteFence,
      OR: [
        { lastError: null },
        { NOT: { lastError: { startsWith: UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX } } },
      ],
    },
    data: { processingAt: new Date() },
  });
  return authorized.count === 1;
}

export async function authorizeExternalStorageDelete(
  db: PrismaClient,
  jobId: string,
  leaseOwner: string,
  storageDriver: string,
  deleteFence: number,
) {
  return authorizeExternalStorageDeleteOn(db, jobId, leaseOwner, storageDriver, deleteFence);
}

async function completeExternalStorageDeleteOn(
  db: MediaCleanupDb,
  jobId: string,
  leaseOwner: string,
  deleteFence: number,
) {
  const completed = await db.mediaCleanupJob.updateMany({
    where: {
      id: jobId,
      leaseOwner,
      status: MEDIA_CLEANUP_STATUS.processing,
      deleteFence,
      OR: [
        { lastError: null },
        { NOT: { lastError: { startsWith: UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX } } },
      ],
    },
    data: {
      status: MEDIA_CLEANUP_STATUS.completed,
      storageDeleted: true,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      lastError: null,
    },
  });
  return completed.count === 1;
}

async function releaseProcessingToPendingOn(
  db: MediaCleanupDb,
  jobId: string,
  leaseOwner: string,
  error: unknown,
  retryDelay: number,
) {
  const released = await db.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: {
      status: MEDIA_CLEANUP_STATUS.pending,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: new Date(Date.now() + retryDelay),
      lastError: errorText(error),
    },
  });
  return released.count === 1;
}

async function quarantineMismatchProcessingJobOn(
  db: MediaCleanupDb,
  jobId: string,
  leaseOwner: string,
) {
  const quarantined = await db.mediaCleanupJob.updateMany({
    where: {
      id: jobId,
      leaseOwner,
      status: MEDIA_CLEANUP_STATUS.processing,
      lastError: { startsWith: UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX },
    },
    data: {
      status: MEDIA_CLEANUP_STATUS.manual_review,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      storageDeleted: false,
      deleteFence: { increment: 1 },
    },
  });
  return quarantined.count === 1;
}

async function resolveAuthorizeFailureOn(
  db: MediaCleanupDb,
  jobId: string,
  leaseOwner: string,
): Promise<MediaCleanupResult> {
  const refreshed = await db.mediaCleanupJob.findUnique({
    where: { id: jobId },
    select: { status: true, lastError: true },
  });
  if (refreshed?.status === MEDIA_CLEANUP_STATUS.manual_review) {
    return { state: "already_done", status: "manual_review" };
  }
  if (hasUploadDriverMismatchMarker(refreshed?.lastError)) {
    if (await quarantineMismatchProcessingJobOn(db, jobId, leaseOwner)) {
      return { state: "cancelled", reason: "upload_driver_mismatch_tagged" };
    }
  }
  return { state: "lease_lost" };
}

export async function reconcileLateUploadObject(
  db: PrismaClient,
  params: {
    workspaceId: string;
    reservationJobId: string;
    uploadLeaseOwner: string;
    expectedReservationKey: string;
    objectKey: string;
    reportedDriver: string;
    configuredDriver: string;
  },
) {
  if (params.reportedDriver !== params.configuredDriver) {
    const reason = `${UPLOAD_DRIVER_MISMATCH_ERROR_PREFIX}:reported=${params.reportedDriver}:key=${params.objectKey}:configured=${params.configuredDriver}:late_after_lease_lost`;
    await tagUploadDriverMismatchOnReservation(db, params.reservationJobId, reason);
    const outcome = await resolveDriverMismatchUploadReservation(
      db,
      params.reservationJobId,
      params.uploadLeaseOwner,
      reason,
    );
    return { kind: "driver_mismatch" as const, outcome };
  }

  const reservation = await db.mediaCleanupJob.findUnique({ where: { id: params.reservationJobId } });
  if (
    reservation &&
    reservation.status === MEDIA_CLEANUP_STATUS.processing &&
    reservation.leaseOwner === params.uploadLeaseOwner
  ) {
    return { kind: "reservation_still_held" as const };
  }

  const job = await enqueueOrphanObjectCleanup(db, {
    workspaceId: params.workspaceId,
    storageKey: params.objectKey,
    storageDriver: params.configuredDriver,
  });
  return { kind: "enqueued" as const, jobId: job.id };
}

export async function processMediaCleanup(
  db: PrismaClient,
  storage: StorageDriver,
  jobId: string,
  leaseOwner: string = randomUUID(),
): Promise<MediaCleanupResult> {
  await sweepDriverMismatchQuarantineCandidates(db);
  try {
    if (!(await claim(db, jobId, leaseOwner))) {
      return await unclaimedState(db, jobId);
    }
  } catch (error) {
    return { state: "pending", reason: "claim_failed", error };
  }

  let attempts = 1;
  try {
    const job = await db.mediaCleanupJob.findUnique({ where: { id: jobId } });
    if (!job || job.leaseOwner !== leaseOwner || job.status !== MEDIA_CLEANUP_STATUS.processing) {
      return { state: "lease_lost" };
    }
    attempts = job.attempts;

    // Checked before touching the database: a job written for another backend must not be
    // "completed" by deleting a same-named key somewhere else.
    if (job.attempts > CLEANUP_MAX_ATTEMPTS) {
      await abortJob(db, job.id, leaseOwner, "max_attempts_exceeded");
      return { state: "cancelled", reason: "max_attempts_exceeded" };
    }
    if (job.storageDriver !== storage.driver) {
      const reason = `storage_driver_mismatch:${job.storageDriver}!=${storage.driver}`;
      await abortJob(db, job.id, leaseOwner, reason);
      return { state: "cancelled", reason: "storage_driver_mismatch" };
    }
    if (!storage.delete) {
      await abortJob(db, job.id, leaseOwner, "storage_delete_unavailable");
      return { state: "cancelled", reason: "storage_delete_unavailable" };
    }

    // The MediaAsset row goes first, under the same row lock that saveDraft takes before linking
    // media to a post. Once it commits nothing can attach this object any more, so the external
    // delete below cannot race with a new PostMedia row.
    const phase = await db.$transaction(async (tx): Promise<DbPhase> => {
      const owned = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "MediaCleanupJob"
        WHERE "id" = ${job.id} AND "leaseOwner" = ${leaseOwner} AND "status" = 'processing'
        FOR UPDATE`;
      if (owned.length !== 1) return { outcome: "lease_lost" };

      const lockedJob = await tx.mediaCleanupJob.findUnique({
        where: { id: job.id },
        select: { lastError: true, deleteFence: true },
      });
      if (hasUploadDriverMismatchMarker(lockedJob?.lastError)) {
        await quarantineProcessingJob(tx, job.id, leaseOwner, lockedJob!.lastError!);
        return { outcome: "cancelled", reason: "upload_driver_mismatch_tagged" };
      }

      // A job without mediaAssetId is for an orphaned object only (failed upload); if a row now
      // owns that key it is a live library file and must not be removed.
      const byKey = await tx.mediaAsset.findUnique({ where: { storageKey: job.storageKey }, select: { id: true } });
      const assetId = job.mediaAssetId;
      if (byKey && byKey.id !== assetId) {
        await cancelJob(tx, job.id, leaseOwner, "storage_key_in_use");
        return { outcome: "cancelled", reason: "storage_key_in_use" };
      }

      if (assetId) {
        await tx.$queryRaw`SELECT "id" FROM "MediaAsset" WHERE "id" = ${assetId} FOR UPDATE`;
        const asset = await tx.mediaAsset.findUnique({ where: { id: assetId } });
        if (asset) {
          if (asset.workspaceId !== job.workspaceId || asset.storageKey !== job.storageKey) {
            await cancelJob(tx, job.id, leaseOwner, "media_asset_mismatch");
            return { outcome: "cancelled", reason: "media_asset_mismatch" };
          }
          const usage = await tx.postMedia.count({ where: { mediaId: asset.id } });
          if (usage > 0) {
            await cancelJob(tx, job.id, leaseOwner, "media_in_use");
            return { outcome: "cancelled", reason: "media_in_use" };
          }
          const deleted = await tx.mediaAsset.deleteMany({ where: { id: asset.id, workspaceId: job.workspaceId } });
          if (deleted.count !== 1) throw new Error("media_asset_delete_failed");
        }
      }
      return { outcome: "delete_object", deleteFence: lockedJob!.deleteFence };
    });

    if (phase.outcome === "lease_lost") return { state: "lease_lost" };
    if (phase.outcome === "cancelled") return { state: "cancelled", reason: phase.reason };

    if (
      !(await renewMediaCleanupProcessingLease(
        db,
        job.id,
        leaseOwner,
        cleanupExternalDeleteLeaseMs(storage),
      ))
    ) {
      return { state: "lease_lost" };
    }

    return await withMediaCleanupJobExternalDeleteCoordination(db, job.id, storage, async (tx) => {
      const snapshot = await tx.mediaCleanupJob.findUnique({
        where: { id: job.id },
        select: {
          leaseOwner: true,
          status: true,
          storageDriver: true,
          deleteFence: true,
          lastError: true,
        },
      });
      const authorized =
        snapshot?.leaseOwner === leaseOwner &&
        snapshot.status === MEDIA_CLEANUP_STATUS.processing &&
        snapshot.storageDriver === storage.driver &&
        snapshot.deleteFence === phase.deleteFence &&
        !hasUploadDriverMismatchMarker(snapshot.lastError);

      if (!authorized) {
        await sweepDriverMismatchQuarantineCandidates(db);
        return resolveAuthorizeFailureOn(tx, job.id, leaseOwner);
      }

      const deleteObject = storage.delete;
      if (!deleteObject) {
        return { state: "cancelled", reason: "storage_delete_unavailable" };
      }

      try {
        await deleteObject.call(storage, job.storageKey);
      } catch (error) {
        await releaseProcessingToPendingOn(
          tx,
          job.id,
          leaseOwner,
          `storage_delete_failed:${errorText(error)}`,
          retryDelayMs(attempts),
        );
        return { state: "pending", reason: "storage_delete_failed", error };
      }

      try {
        if (await completeExternalStorageDeleteOn(tx, job.id, leaseOwner, phase.deleteFence)) {
          return { state: "completed" };
        }
        return resolveAuthorizeFailureOn(tx, job.id, leaseOwner);
      } catch (error) {
        await releaseProcessingToPendingOn(
          tx,
          job.id,
          leaseOwner,
          `completion_failed:${errorText(error)}`,
          retryDelayMs(attempts),
        );
        return { state: "pending", reason: "completion_failed", error };
      }
    });
  } catch (error) {
    await releaseQuietly(db, jobId, leaseOwner, error, attempts);
    return { state: "pending", reason: "cleanup_failed", error };
  }
}

async function abortJob(db: PrismaClient, jobId: string, leaseOwner: string, reason: string) {
  await db.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: {
      status: MEDIA_CLEANUP_STATUS.cancelled,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      lastError: reason,
    },
  });
}

async function cancelJob(tx: Prisma.TransactionClient, jobId: string, leaseOwner: string, reason: string) {
  await tx.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: {
      status: MEDIA_CLEANUP_STATUS.cancelled,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      lastError: reason,
    },
  });
}

async function quarantineProcessingJob(
  tx: Prisma.TransactionClient,
  jobId: string,
  leaseOwner: string,
  reason: string,
) {
  await tx.mediaCleanupJob.updateMany({
    where: { id: jobId, leaseOwner, status: MEDIA_CLEANUP_STATUS.processing },
    data: {
      status: MEDIA_CLEANUP_STATUS.manual_review,
      leaseOwner: null,
      processingAt: null,
      leaseUntil: null,
      lastError: reason.slice(0, 500),
      storageDeleted: false,
      deleteFence: { increment: 1 },
    },
  });
}

export async function processPendingMediaCleanupJobs(db: PrismaClient, storage: StorageDriver, workspaceId?: string) {
  await sweepDriverMismatchQuarantineCandidates(db);
  const now = new Date();
  const jobs = await db.mediaCleanupJob.findMany({
    where: {
      ...(workspaceId ? { workspaceId } : {}),
      OR: [
        { status: MEDIA_CLEANUP_STATUS.pending, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
        { status: MEDIA_CLEANUP_STATUS.processing, OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
      ],
    },
    select: { id: true },
    orderBy: { createdAt: "asc" },
    take: RECOVERY_BATCH,
  });
  const summary = { completed: 0, cancelled: 0, pending: 0, skipped: 0, errors: [] as string[] };
  for (const job of jobs) {
    const result = await processMediaCleanup(db, storage, job.id);
    if (result.state === "completed") summary.completed += 1;
    else if (result.state === "cancelled") summary.cancelled += 1;
    else if (result.state === "pending") {
      summary.pending += 1;
      summary.errors.push(`${job.id}:${result.reason}`);
    } else summary.skipped += 1;
  }
  return summary;
}

export async function lockMediaAssetsForMutation(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  mediaAssetIds: string[],
) {
  // Sorted so that two transactions locking overlapping sets always take the locks in the same
  // order and cannot deadlock each other.
  const uniqueIds = [...new Set(mediaAssetIds.filter(Boolean))].sort();
  for (const mediaAssetId of uniqueIds) {
    await tx.$queryRaw`SELECT "id" FROM "MediaAsset" WHERE "id" = ${mediaAssetId} FOR UPDATE`;
    const asset = await tx.mediaAsset.findUnique({ where: { id: mediaAssetId } });
    if (!asset || asset.workspaceId !== workspaceId) {
      throw new AccessError(404, "Медиафайл не найден.");
    }
  }
}
