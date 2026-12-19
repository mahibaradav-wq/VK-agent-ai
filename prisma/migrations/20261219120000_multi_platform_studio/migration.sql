-- CreateEnum
CREATE TYPE "PlatformDraftStatus" AS ENUM ('draft', 'in_editing', 'ready', 'scheduled', 'queued', 'publishing', 'published', 'failed', 'requires_manual_publishing', 'waiting_platform_approval');

-- CreateTable
CREATE TABLE "ContentIdea" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "brief" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ContentIdea_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformDraft" (
    "id" TEXT NOT NULL,
    "ideaId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "status" "PlatformDraftStatus" NOT NULL DEFAULT 'draft',
    "socialAccountId" TEXT,
    "scheduledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformDraft_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformDraftVersion" (
    "id" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "subtitle" TEXT NOT NULL DEFAULT '',
    "body" TEXT NOT NULL,
    "bodyJson" TEXT NOT NULL DEFAULT '{}',
    "promptKind" TEXT NOT NULL DEFAULT '',
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersededAt" TIMESTAMP(3),

    CONSTRAINT "PlatformDraftVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformDraftMedia" (
    "id" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "mediaId" TEXT NOT NULL,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,
    "role" TEXT NOT NULL DEFAULT 'attachment',

    CONSTRAINT "PlatformDraftMedia_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PlatformDraftPublishJob" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "draftId" TEXT NOT NULL,
    "draftVersionId" TEXT NOT NULL,
    "platform" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "status" "PublishJobStatus" NOT NULL DEFAULT 'pending',
    "attemptCount" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 5,
    "lastError" TEXT,
    "externalId" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "PlatformDraftPublishJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContentIdea_workspaceId_projectId_createdAt_idx" ON "ContentIdea"("workspaceId", "projectId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformDraft_ideaId_platform_key" ON "PlatformDraft"("ideaId", "platform");

-- CreateIndex
CREATE INDEX "PlatformDraft_workspaceId_projectId_platform_status_idx" ON "PlatformDraft"("workspaceId", "projectId", "platform", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformDraftVersion_draftId_number_key" ON "PlatformDraftVersion"("draftId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformDraftMedia_draftId_mediaId_key" ON "PlatformDraftMedia"("draftId", "mediaId");

-- CreateIndex
CREATE UNIQUE INDEX "PlatformDraftPublishJob_idempotencyKey_key" ON "PlatformDraftPublishJob"("idempotencyKey");

-- CreateIndex
CREATE INDEX "PlatformDraftPublishJob_workspaceId_status_updatedAt_idx" ON "PlatformDraftPublishJob"("workspaceId", "status", "updatedAt");

-- CreateIndex
CREATE INDEX "PlatformDraftPublishJob_draftId_status_idx" ON "PlatformDraftPublishJob"("draftId", "status");

-- AddForeignKey
ALTER TABLE "ContentIdea" ADD CONSTRAINT "ContentIdea_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentIdea" ADD CONSTRAINT "ContentIdea_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContentIdea" ADD CONSTRAINT "ContentIdea_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraft" ADD CONSTRAINT "PlatformDraft_ideaId_fkey" FOREIGN KEY ("ideaId") REFERENCES "ContentIdea"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraft" ADD CONSTRAINT "PlatformDraft_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraft" ADD CONSTRAINT "PlatformDraft_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraft" ADD CONSTRAINT "PlatformDraft_socialAccountId_fkey" FOREIGN KEY ("socialAccountId") REFERENCES "SocialAccount"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftVersion" ADD CONSTRAINT "PlatformDraftVersion_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "PlatformDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftVersion" ADD CONSTRAINT "PlatformDraftVersion_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftMedia" ADD CONSTRAINT "PlatformDraftMedia_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "PlatformDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftMedia" ADD CONSTRAINT "PlatformDraftMedia_mediaId_fkey" FOREIGN KEY ("mediaId") REFERENCES "MediaAsset"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftPublishJob" ADD CONSTRAINT "PlatformDraftPublishJob_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftPublishJob" ADD CONSTRAINT "PlatformDraftPublishJob_draftId_fkey" FOREIGN KEY ("draftId") REFERENCES "PlatformDraft"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftPublishJob" ADD CONSTRAINT "PlatformDraftPublishJob_draftVersionId_fkey" FOREIGN KEY ("draftVersionId") REFERENCES "PlatformDraftVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PlatformDraftPublishJob" ADD CONSTRAINT "PlatformDraftPublishJob_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;