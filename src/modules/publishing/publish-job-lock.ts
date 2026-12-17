import type { Prisma } from "@prisma/client";

export type LockedPublishJobRow = {
  id: string;
  status: string;
  postId: string;
  nextAttemptAt: Date | null;
  attemptCount: number;
};

export async function lockPublishJobById(tx: Prisma.TransactionClient, jobId: string) {
  const rows = await tx.$queryRaw<LockedPublishJobRow[]>`
    SELECT id, status, "postId", "nextAttemptAt", "attemptCount"
    FROM "PublishJob"
    WHERE id = ${jobId}
    FOR UPDATE
  `;
  return rows[0] ?? null;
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