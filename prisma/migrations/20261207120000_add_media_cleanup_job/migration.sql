CREATE TABLE "MediaCleanupJob" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "mediaAssetId" TEXT,
    "storageKey" TEXT NOT NULL,
    "storageDriver" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "leaseOwner" TEXT,
    "processingAt" TIMESTAMP(3),
    "leaseUntil" TIMESTAMP(3),
    "storageDeleted" BOOLEAN NOT NULL DEFAULT false,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "MediaCleanupJob_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MediaCleanupJob_workspaceId_fkey"
        FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "MediaCleanupJob_workspaceId_status_createdAt_idx"
ON "MediaCleanupJob"("workspaceId", "status", "createdAt");

CREATE INDEX "MediaCleanupJob_status_leaseUntil_idx"
ON "MediaCleanupJob"("status", "leaseUntil");
