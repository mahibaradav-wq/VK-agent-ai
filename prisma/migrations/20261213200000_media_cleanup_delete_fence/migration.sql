-- Fencing token for external delete: incremented when upload reports driver mismatch or quarantine.
ALTER TABLE "MediaCleanupJob" ADD COLUMN "deleteFence" INTEGER NOT NULL DEFAULT 0;

-- Consolidate duplicate active rows before partial unique index (manual_review, no storage delete).
WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY "workspaceId", "storageKey"
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS rn
  FROM "MediaCleanupJob"
  WHERE status IN ('pending', 'processing')
)
UPDATE "MediaCleanupJob" AS j
SET
  status = 'manual_review',
  "leaseOwner" = NULL,
  "processingAt" = NULL,
  "leaseUntil" = NULL,
  "lastError" = 'duplicate_active_job_requires_review',
  "storageDeleted" = false,
  "deleteFence" = j."deleteFence" + 1
FROM ranked AS r
WHERE j.id = r.id AND r.rn > 1;

-- At most one active cleanup job per workspace storage key.
CREATE UNIQUE INDEX "MediaCleanupJob_workspace_storage_key_active_key"
  ON "MediaCleanupJob" ("workspaceId", "storageKey")
  WHERE "status" IN ('pending', 'processing');