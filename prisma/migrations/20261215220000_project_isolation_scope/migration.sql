-- Project isolation: scope VK Watch and MediaAsset per project (backfill from legacy workspace rows).

ALTER TABLE "VkWatchCredential" ADD COLUMN "projectId" TEXT;

UPDATE "VkWatchCredential" AS c
SET "projectId" = sub."projectId"
FROM (
  SELECT DISTINCT ON (c2."workspaceId")
    c2.id AS credential_id,
    p.id AS "projectId"
  FROM "VkWatchCredential" AS c2
  INNER JOIN "Project" AS p ON p."workspaceId" = c2."workspaceId" AND p."archivedAt" IS NULL
  ORDER BY c2."workspaceId", p."createdAt" ASC, p.id ASC
) AS sub
WHERE c.id = sub.credential_id;

DELETE FROM "VkWatchCredential" WHERE "projectId" IS NULL;

ALTER TABLE "VkWatchCredential" ALTER COLUMN "projectId" SET NOT NULL;

ALTER TABLE "VkWatchCredential" DROP CONSTRAINT IF EXISTS "VkWatchCredential_workspaceId_key";

DROP INDEX IF EXISTS "VkWatchCredential_workspaceId_key";

CREATE UNIQUE INDEX "VkWatchCredential_workspaceId_projectId_key"
  ON "VkWatchCredential" ("workspaceId", "projectId");

CREATE INDEX "VkWatchCredential_projectId_idx" ON "VkWatchCredential" ("projectId");

ALTER TABLE "VkWatchCredential"
  ADD CONSTRAINT "VkWatchCredential_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "VkWatchCommunity" ADD COLUMN "projectId" TEXT;

UPDATE "VkWatchCommunity" AS comm
SET "projectId" = sub."projectId"
FROM (
  SELECT DISTINCT ON (c."workspaceId")
    c.id AS community_id,
    p.id AS "projectId"
  FROM "VkWatchCommunity" AS c
  INNER JOIN "Project" AS p ON p."workspaceId" = c."workspaceId" AND p."archivedAt" IS NULL
  ORDER BY c."workspaceId", p."createdAt" ASC, p.id ASC
) AS sub
WHERE comm.id = sub.community_id;

DELETE FROM "VkWatchCommunity" WHERE "projectId" IS NULL;

ALTER TABLE "VkWatchCommunity" ALTER COLUMN "projectId" SET NOT NULL;

ALTER TABLE "VkWatchCommunity" DROP CONSTRAINT IF EXISTS "VkWatchCommunity_workspaceId_screenName_key";
DROP INDEX IF EXISTS "VkWatchCommunity_workspaceId_screenName_key";

CREATE UNIQUE INDEX "VkWatchCommunity_workspaceId_projectId_screenName_key"
  ON "VkWatchCommunity" ("workspaceId", "projectId", "screenName");

ALTER TABLE "VkWatchCommunity"
  ADD CONSTRAINT "VkWatchCommunity_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "VkWatchCommunity_projectId_createdAt_idx" ON "VkWatchCommunity" ("projectId", "createdAt");

ALTER TABLE "MediaAsset" ADD COLUMN "projectId" TEXT;

UPDATE "MediaAsset" AS m
SET "projectId" = sub."projectId"
FROM (
  SELECT DISTINCT ON (m2."workspaceId")
    m2.id AS media_id,
    p.id AS "projectId"
  FROM "MediaAsset" AS m2
  INNER JOIN "Project" AS p ON p."workspaceId" = m2."workspaceId" AND p."archivedAt" IS NULL
  ORDER BY m2."workspaceId", p."createdAt" ASC, p.id ASC
) AS sub
WHERE m.id = sub.media_id;

DELETE FROM "MediaAsset" WHERE "projectId" IS NULL;

ALTER TABLE "MediaAsset" ALTER COLUMN "projectId" SET NOT NULL;

ALTER TABLE "MediaAsset"
  ADD CONSTRAINT "MediaAsset_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DROP INDEX IF EXISTS "MediaAsset_workspaceId_createdAt_idx";

CREATE INDEX "MediaAsset_workspaceId_projectId_createdAt_idx"
  ON "MediaAsset" ("workspaceId", "projectId", "createdAt");