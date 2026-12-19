import type { Prisma, PrismaClient } from "@prisma/client";

import {
  AccessError,
  assertActiveProject,
  assertProjectResource,
  assertWorkspaceBound,
} from "@/modules/access/permissions";
import { createAccessService } from "@/modules/access/access-service";
import { lockMediaAssetsForMutation } from "@/modules/media/media-cleanup";
import { parseBodyJson, serializeBodyJson, type PlatformDraftBody } from "@/modules/studio/body-json";
import { generateDraftFromIdeaTemplate } from "@/modules/studio/studio-template-generator";
import { createStudioAiService, type StudioAiGenerateResult } from "@/modules/studio/studio-ai-service";
import type { AiProvider } from "@/server/ai/types";
import { isStudioPlatform, studioPlatformMeta, studioPlatformOrder } from "@/modules/studio/platforms";

const ideaInclude = {
  drafts: {
    orderBy: { platform: "asc" as const },
    include: {
      versions: { orderBy: { number: "desc" as const } },
      media: { include: { media: true }, orderBy: { sortOrder: "asc" as const } },
      socialAccount: true,
      publishJobs: { orderBy: { createdAt: "desc" as const }, take: 5 },
    },
  },
  project: true,
} satisfies Prisma.ContentIdeaInclude;

export type ContentIdeaRecord = Prisma.ContentIdeaGetPayload<{ include: typeof ideaInclude }>;

function currentVersion<T extends { number: number; supersededAt: Date | null }>(versions: T[]) {
  return versions.find((version) => !version.supersededAt) ?? versions[0] ?? null;
}

export function createContentIdeaService(db: PrismaClient) {
  const access = createAccessService(db);

  async function loadProject(workspaceId: string, projectId: string) {
    const project = await db.project.findUnique({ where: { id: projectId } });
    assertActiveProject(workspaceId, project);
    return project;
  }

  async function loadIdeaScoped(workspaceId: string, projectId: string, ideaId: string) {
    const idea = await db.contentIdea.findUnique({ where: { id: ideaId }, include: ideaInclude });
    assertProjectResource(workspaceId, projectId, idea, "Идея контента");
    return idea;
  }

  async function loadDraftScoped(workspaceId: string, projectId: string, draftId: string) {
    const draft = await db.platformDraft.findUnique({
      where: { id: draftId },
      include: {
        versions: { orderBy: { number: "desc" as const } },
        media: true,
        idea: true,
      },
    });
    assertProjectResource(workspaceId, projectId, draft, "Материал площадки");
    return draft;
  }

  async function appendVersion(
    tx: Prisma.TransactionClient,
    input: {
      draftId: string;
      createdById: string;
      title: string;
      subtitle: string;
      body: string;
      bodyJson: string;
      promptKind: string;
    },
  ) {
    const latest = await tx.platformDraftVersion.findFirst({
      where: { draftId: input.draftId },
      orderBy: { number: "desc" },
    });
    const nextNumber = (latest?.number ?? 0) + 1;
    if (latest && !latest.supersededAt) {
      await tx.platformDraftVersion.update({
        where: { id: latest.id },
        data: { supersededAt: new Date() },
      });
    }
    return tx.platformDraftVersion.create({
      data: {
        draftId: input.draftId,
        number: nextNumber,
        title: input.title,
        subtitle: input.subtitle,
        body: input.body,
        bodyJson: input.bodyJson,
        promptKind: input.promptKind,
        createdById: input.createdById,
      },
    });
  }

  return {
    async createIdea(
      userId: string,
      workspaceId: string,
      projectId: string,
      input: { title: string; brief: string },
    ) {
      await access.requirePermission(userId, workspaceId, "post.create");
      await loadProject(workspaceId, projectId);
      const title = input.title.trim();
      const brief = input.brief.trim();
      if (!title || !brief) {
        throw new AccessError(400, "Укажите заголовок и описание идеи.");
      }

      return db.$transaction(async (tx) => {
        const idea = await tx.contentIdea.create({
          data: {
            workspaceId,
            projectId,
            authorId: userId,
            title,
            brief,
          },
        });

        for (const platform of studioPlatformOrder) {
          const meta = studioPlatformMeta(platform)!;
          const generated = generateDraftFromIdeaTemplate(platform, { title, brief });
          const draft = await tx.platformDraft.create({
            data: {
              ideaId: idea.id,
              workspaceId,
              projectId,
              platform,
              contentType: meta.contentType,
              status: "draft",
            },
          });
          await appendVersion(tx, {
            draftId: draft.id,
            createdById: userId,
            title: generated.title,
            subtitle: generated.subtitle,
            body: generated.body,
            bodyJson: generated.bodyJson,
            promptKind: generated.promptKind,
          });
        }

        return tx.contentIdea.findUniqueOrThrow({ where: { id: idea.id }, include: ideaInclude });
      });
    },

    async getIdea(userId: string, workspaceId: string, projectId: string, ideaId: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      return loadIdeaScoped(workspaceId, projectId, ideaId);
    },

    async listIdeas(userId: string, workspaceId: string, projectId: string, limit = 20) {
      await access.requirePermission(userId, workspaceId, "post.view");
      await loadProject(workspaceId, projectId);
      return db.contentIdea.findMany({
        where: { workspaceId, projectId },
        orderBy: { createdAt: "desc" },
        take: limit,
        include: {
          drafts: { select: { id: true, platform: true, status: true } },
        },
      });
    },

    async updateDraftVersion(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      input: {
        title: string;
        subtitle?: string;
        body: string;
        bodyJson?: PlatformDraftBody;
        status?: "draft" | "in_editing" | "ready";
      },
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const draft = await loadDraftScoped(workspaceId, projectId, draftId);

      const title = input.title.trim();
      const body = input.body.trim();
      if (!title || !body) {
        throw new AccessError(400, "Заголовок и текст обязательны.");
      }

      const bodyJson =
        input.bodyJson != null
          ? serializeBodyJson(parseBodyJson(serializeBodyJson(input.bodyJson), draft.platform))
          : serializeBodyJson(parseBodyJson(currentVersion(draft.versions)?.bodyJson ?? "{}", draft.platform));

      return db.$transaction(async (tx) => {
        const version = await appendVersion(tx, {
          draftId,
          createdById: userId,
          title,
          subtitle: input.subtitle?.trim() ?? "",
          body,
          bodyJson,
          promptKind: "manual_edit",
        });
        await tx.platformDraft.update({
          where: { id: draftId },
          data: {
            status: input.status ?? "in_editing",
          },
        });
        return version;
      });
    },

    async regenerateDraftFromIdea(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
    ) {
      return this.generateDraftContent(userId, workspaceId, projectId, draftId, null);
    },

    async generateDraftContent(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      aiProvider: AiProvider | null,
    ) {
      await access.requirePermission(userId, workspaceId, "ai.generate");
      const draft = await loadDraftScoped(workspaceId, projectId, draftId);
      if (!isStudioPlatform(draft.platform)) {
        throw new AccessError(400, "Неизвестная площадка.");
      }
      const idea = await loadIdeaScoped(workspaceId, projectId, draft.ideaId);
      const generated: StudioAiGenerateResult = await createStudioAiService(db, aiProvider).generateForPlatform(
        userId,
        workspaceId,
        draft.platform,
        { title: idea.title, brief: idea.brief },
      );

      return db.$transaction(async (tx) => {
        const version = await appendVersion(tx, {
          draftId,
          createdById: userId,
          title: generated.title,
          subtitle: generated.subtitle,
          body: generated.body,
          bodyJson: generated.bodyJson,
          promptKind: generated.promptKind,
        });
        await tx.platformDraft.update({
          where: { id: draftId },
          data: { status: "in_editing" },
        });
        return version;
      });
    },

    async attachMedia(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      mediaIds: string[],
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      await loadDraftScoped(workspaceId, projectId, draftId);
      const uniqueIds = [...new Set(mediaIds)];
      if (uniqueIds.length === 0) {
        return;
      }

      await db.$transaction(async (tx) => {
        await lockMediaAssetsForMutation(tx, workspaceId, uniqueIds);
        for (const [index, mediaId] of uniqueIds.entries()) {
          const asset = await tx.mediaAsset.findUnique({ where: { id: mediaId } });
          assertWorkspaceBound(workspaceId, asset, "Медиафайл");
          if (asset!.projectId !== projectId) {
            throw new AccessError(403, "Медиафайл принадлежит другому проекту.");
          }
          await tx.platformDraftMedia.upsert({
            where: { draftId_mediaId: { draftId, mediaId } },
            create: { draftId, mediaId, sortOrder: index, role: "attachment" },
            update: { sortOrder: index },
          });
        }
      });
    },

    async detachMedia(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      mediaId: string,
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      await loadDraftScoped(workspaceId, projectId, draftId);
      const link = await db.platformDraftMedia.findUnique({
        where: { draftId_mediaId: { draftId, mediaId } },
      });
      if (!link) {
        throw new AccessError(404, "Медиа не прикреплено к этому черновику.");
      }
      const asset = await db.mediaAsset.findUnique({ where: { id: mediaId } });
      assertWorkspaceBound(workspaceId, asset, "Медиафайл");
      if (asset!.projectId !== projectId) {
        throw new AccessError(403, "Медиафайл принадлежит другому проекту.");
      }
      await db.platformDraftMedia.delete({
        where: { draftId_mediaId: { draftId, mediaId } },
      });
    },

    async restoreVersion(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      versionNumber: number,
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const draft = await loadDraftScoped(workspaceId, projectId, draftId);
      const source = draft.versions.find((item) => item.number === versionNumber);
      if (!source) {
        throw new AccessError(404, "Версия не найдена.");
      }
      return db.$transaction(async (tx) => {
        const version = await appendVersion(tx, {
          draftId,
          createdById: userId,
          title: source.title,
          subtitle: source.subtitle,
          body: source.body,
          bodyJson: source.bodyJson,
          promptKind: `restore:v${versionNumber}`,
        });
        await tx.platformDraft.update({
          where: { id: draftId },
          data: { status: "in_editing" },
        });
        return version;
      });
    },

    async scheduleDraft(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      scheduledAt: Date | null,
    ) {
      await access.requirePermission(userId, workspaceId, "post.update");
      const draft = await loadDraftScoped(workspaceId, projectId, draftId);
      if (draft.status === "queued" || draft.status === "publishing") {
        throw new AccessError(409, "Нельзя менять расписание во время отправки.");
      }
      if (draft.status === "published" && scheduledAt) {
        throw new AccessError(409, "Опубликованный материал нельзя перенести в расписание.");
      }
      if (scheduledAt && Number.isNaN(scheduledAt.getTime())) {
        throw new AccessError(400, "Укажите локальные дату и время.");
      }
      return db.platformDraft.update({
        where: { id: draftId },
        data: {
          scheduledAt,
          status: scheduledAt ? "scheduled" : draft.status === "scheduled" ? "ready" : draft.status,
        },
      });
    },

    async listVersions(userId: string, workspaceId: string, projectId: string, draftId: string) {
      await access.requirePermission(userId, workspaceId, "post.view");
      await loadDraftScoped(workspaceId, projectId, draftId);
      return db.platformDraftVersion.findMany({
        where: { draftId },
        orderBy: { number: "desc" },
      });
    },

    async bindSocialAccount(
      userId: string,
      workspaceId: string,
      projectId: string,
      draftId: string,
      socialAccountId: string | null,
    ) {
      await access.requirePermission(userId, workspaceId, "social.view");
      const draft = await loadDraftScoped(workspaceId, projectId, draftId);
      if (socialAccountId) {
        const account = await db.socialAccount.findUnique({ where: { id: socialAccountId } });
        assertWorkspaceBound(workspaceId, account, "Социальный аккаунт");
        if (account!.projectId !== projectId) {
          throw new AccessError(403, "Аккаунт принадлежит другому проекту.");
        }
        if (account!.platform !== draft.platform) {
          throw new AccessError(400, "Аккаунт не относится к этой площадке.");
        }
      }
      return db.platformDraft.update({
        where: { id: draftId },
        data: { socialAccountId },
      });
    },

    getCurrentVersion<
      T extends {
        number: number;
        supersededAt: Date | null;
        title: string;
        body: string;
        subtitle: string;
        bodyJson: string;
      },
    >(draft: { versions: T[] }) {
      return currentVersion(draft.versions);
    },

    ideaInclude,
  };
}