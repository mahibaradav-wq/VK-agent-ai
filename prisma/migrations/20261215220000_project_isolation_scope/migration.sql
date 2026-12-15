-- Project isolation: scope VK Watch and MediaAsset per project (backfill all rows per workspace).

-- Abort before any DDL if a workspace with legacy rows has no active project.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "VkWatchCredential" AS c
    WHERE NOT EXISTS (
      SELECT 1
      FROM "Project" AS p
      WHERE p."workspaceId" = c."workspaceId"
        AND p."archivedAt" IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'project_isolation_migration: VkWatchCredential exists for a workspace with no active project';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "VkWatchCommunity" AS c
    WHERE NOT EXISTS (
      SELECT 1
      FROM "Project" AS p
      WHERE p."workspaceId" = c."workspaceId"
        AND p."archivedAt" IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'project_isolation_migration: VkWatchCommunity exists for a workspace with no active project';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM "MediaAsset" AS m
    WHERE NOT EXISTS (
      SELECT 1
      FROM "Project" AS p
      WHERE p."workspaceId" = m."workspaceId"
        AND p."archivedAt" IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'project_isolation_migration: MediaAsset exists for a workspace with no active project';
  END IF;
END $$;

ALTER TABLE "VkWatchCredential" ADD COLUMN IF NOT EXISTS "projectId" TEXT;

UPDATE "VkWatchCredential" AS c
SET "projectId" = pick."projectId"
FROM (
  SELECT DISTINCT ON (p."workspaceId")
    p."workspaceId",
    p.id AS "projectId"
  FROM "Project" AS p
  WHERE p."archivedAt" IS NULL
  ORDER BY p."workspaceId", p."createdAt" ASC, p.id ASC
) AS pick
WHERE c."workspaceId" = pick."workspaceId";

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "VkWatchCredential" WHERE "projectId" IS NULL) THEN
    RAISE EXCEPTION 'project_isolation_migration: VkWatchCredential row without projectId after backfill';
  END IF;
END $$;

ALTER TABLE "VkWatchCredential" ALTER COLUMN "projectId" SET NOT NULL;

ALTER TABLE "VkWatchCredential" DROP CONSTRAINT IF EXISTS "VkWatchCredential_workspaceId_key";

DROP INDEX IF EXISTS "VkWatchCredential_workspaceId_key";

CREATE UNIQUE INDEX "VkWatchCredential_workspaceId_projectId_key"
  ON "VkWatchCredential" ("workspaceId", "projectId");

CREATE INDEX IF NOT EXISTS "VkWatchCredential_projectId_idx" ON "VkWatchCredential" ("projectId");

ALTER TABLE "VkWatchCredential"
  DROP CONSTRAINT IF EXISTS "VkWatchCredential_projectId_fkey";

ALTER TABLE "VkWatchCredential"
  ADD CONSTRAINT "VkWatchCredential_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "VkWatchCommunity" ADD COLUMN IF NOT EXISTS "projectId" TEXT;

UPDATE "VkWatchCommunity" AS comm
SET "projectId" = pick."projectId"
FROM (
  SELECT DISTINCT ON (p."workspaceId")
    p."workspaceId",
    p.id AS "projectId"
  FROM "Project" AS p
  WHERE p."archivedAt" IS NULL
  ORDER BY p."workspaceId", p."createdAt" ASC, p.id ASC
) AS pick
WHERE comm."workspaceId" = pick."workspaceId";

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "VkWatchCommunity" WHERE "projectId" IS NULL) THEN
    RAISE EXCEPTION 'project_isolation_migration: VkWatchCommunity row without projectId after backfill';
  END IF;
END $$;

ALTER TABLE "VkWatchCommunity" ALTER COLUMN "projectId" SET NOT NULL;

ALTER TABLE "VkWatchCommunity" DROP CONSTRAINT IF EXISTS "VkWatchCommunity_workspaceId_screenName_key";
DROP INDEX IF EXISTS "VkWatchCommunity_workspaceId_screenName_key";

CREATE UNIQUE INDEX "VkWatchCommunity_workspaceId_projectId_screenName_key"
  ON "VkWatchCommunity" ("workspaceId", "projectId", "screenName");

ALTER TABLE "VkWatchCommunity"
  DROP CONSTRAINT IF EXISTS "VkWatchCommunity_projectId_fkey";

ALTER TABLE "VkWatchCommunity"
  ADD CONSTRAINT "VkWatchCommunity_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX IF NOT EXISTS "VkWatchCommunity_projectId_createdAt_idx" ON "VkWatchCommunity" ("projectId", "createdAt");

ALTER TABLE "MediaAsset" ADD COLUMN IF NOT EXISTS "projectId" TEXT;

UPDATE "MediaAsset" AS m
SET "projectId" = pick."projectId"
FROM (
  SELECT DISTINCT ON (p."workspaceId")
    p."workspaceId",
    p.id AS "projectId"
  FROM "Project" AS p
  WHERE p."archivedAt" IS NULL
  ORDER BY p."workspaceId", p."createdAt" ASC, p.id ASC
) AS pick
WHERE m."workspaceId" = pick."workspaceId";

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "MediaAsset" WHERE "projectId" IS NULL) THEN
    RAISE EXCEPTION 'project_isolation_migration: MediaAsset row without projectId after backfill';
  END IF;
END $$;

ALTER TABLE "MediaAsset" ALTER COLUMN "projectId" SET NOT NULL;

ALTER TABLE "MediaAsset"
  DROP CONSTRAINT IF EXISTS "MediaAsset_projectId_fkey";

ALTER TABLE "MediaAsset"
  ADD CONSTRAINT "MediaAsset_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP INDEX IF EXISTS "MediaAsset_workspaceId_createdAt_idx";

CREATE INDEX "MediaAsset_workspaceId_projectId_createdAt_idx"
  ON "MediaAsset" ("workspaceId", "projectId", "createdAt");