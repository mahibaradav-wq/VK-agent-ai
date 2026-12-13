-- Fencing token for external delete: incremented when upload reports driver mismatch or quarantine.
ALTER TABLE "MediaCleanupJob" ADD COLUMN "deleteFence" INTEGER NOT NULL DEFAULT 0;

-- At most one active cleanup job per workspace storage key.
CREATE UNIQUE INDEX "MediaCleanupJob_workspace_storage_key_active_key"
  ON "MediaCleanupJob" ("workspaceId", "storageKey")
  WHERE "status" IN ('pending', 'processing');