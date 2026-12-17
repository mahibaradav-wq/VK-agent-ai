import type { Prisma, PrismaClient } from "@prisma/client";

import { getPublishCoordination } from "@/modules/publishing/publish-coordination";

export type LockedPublishJobRow = {
  id: string;
  status: string;
  postId: string;
  nextAttemptAt: Date | null;
  attemptCount: number;
};

export async function lockPostById(tx: Prisma.TransactionClient, postId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`
  SELECT id FROM "Post" WHERE id = ${postId} FOR UPDATE
  `;
  return rows[0] ?? null;
}

export async function lockPublishJobById(tx: Prisma.TransactionClient, jobId: string) {
  const coordination = getPublishCoordination();
  await coordination?.beforePublishJobLockAcquire?.();
  const rows = await tx.$queryRaw<LockedPublishJobRow[]>`
    SELECT id, status, "postId", "nextAttemptAt", "attemptCount"
    FROM "PublishJob"
    WHERE id = ${jobId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
}

export async function currentTransactionBackendPid(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
  return rows[0]?.pid ?? null;
}

/** How many DB sessions are blocked waiting on `blockingPid` (PostgreSQL row-lock wait). */
export async function countSessionsBlockedBy(db: PrismaClient, blockingPid: number) {
  const rows = await db.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*)::bigint AS count
    FROM pg_stat_activity
    WHERE cardinality(pg_blocking_pids(pid)) > 0
      AND ${blockingPid} = ANY(pg_blocking_pids(pid))
  `;
  return Number(rows[0]?.count ?? 0);
}

export function isPublishJobClaimable(job: LockedPublishJobRow, at: Date) {
  if (job.status !== "pending") {
    return false;
  }
  if (job.nextAttemptAt && job.nextAttemptAt > at) {
    return false;
  }
  return true;
}

export function isPublishJobBlockingManualAuthorize(job: LockedPublishJobRow) {
  return job.status === "claimed" || job.status === "processing";
}

export function isPrismaSerializationFailure(error: unknown) {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code: string }).code === "P2034"
  );
}