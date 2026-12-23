-- Fail closed if any job points at a missing project before adding the FK.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM "PlatformDraftPublishJob" job
    LEFT JOIN "Project" project ON project.id = job."projectId"
    WHERE project.id IS NULL
  ) THEN
    RAISE EXCEPTION 'PlatformDraftPublishJob.projectId has orphan rows';
  END IF;
END $$;

CREATE INDEX "PlatformDraftPublishJob_projectId_idx" ON "PlatformDraftPublishJob"("projectId");

ALTER TABLE "PlatformDraftPublishJob"
  ADD CONSTRAINT "PlatformDraftPublishJob_projectId_fkey"
  FOREIGN KEY ("projectId") REFERENCES "Project"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
