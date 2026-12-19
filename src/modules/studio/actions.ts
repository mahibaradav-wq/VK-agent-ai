"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { auth } from "@/auth";
import { AccessError } from "@/modules/access/permissions";
import { parseBodyJson } from "@/modules/studio/body-json";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createMediaService } from "@/modules/media/media-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { prisma } from "@/server/db/prisma";
import { storage } from "@/server/storage";
import { localDateTimeToUtc, parseTimezone } from "@/modules/calendar/timezone";
import { stampStudioState, type StudioBannerState } from "@/modules/studio/studio-banner";

export type StudioFormState = StudioBannerState;

async function requireUserId() {
  const session = await auth();
  if (!session?.user?.id) {
    throw new AccessError(403, "Нужна авторизация.");
  }
  return session.user.id;
}

function readField(formData: FormData, name: string) {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

export async function createMultiStudioIdea(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const title = readField(formData, "title");
    const brief = readField(formData, "brief");
    const idea = await createContentIdeaService(prisma).createIdea(userId, workspaceId, projectId, { title, brief });
    revalidatePath("/app/multi-studio");
    redirect(`/app/multi-studio/${idea.id}`);
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function savePlatformDraft(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    const title = readField(formData, "title");
    const subtitle = readField(formData, "subtitle");
    const body = readField(formData, "body");
    const platform = readField(formData, "platform");
    const bodyJsonRaw = readField(formData, "bodyJson");
    const bodyJson = bodyJsonRaw ? parseBodyJson(bodyJsonRaw, platform) : undefined;

    await createContentIdeaService(prisma).updateDraftVersion(userId, workspaceId, projectId, draftId, {
      title,
      subtitle,
      body,
      bodyJson,
      status: "in_editing",
    });
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return stampStudioState("success", "Черновик сохранён.");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function regeneratePlatformDraft(formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    await createContentIdeaService(prisma).regenerateDraftFromIdea(userId, workspaceId, projectId, draftId);
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return stampStudioState("success", "Материал пересобран по шаблону площадки (без платного AI).");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function uploadPlatformDraftMedia(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    const file = formData.get("file");
    if (!(file instanceof File) || file.size === 0) {
      return stampStudioState("invalid", "Выберите файл.");
    }
    const media = createMediaService(prisma, storage);
    const asset = await media.upload(userId, workspaceId, projectId, {
      filename: file.name,
      declaredType: file.type,
      bytes: new Uint8Array(await file.arrayBuffer()),
    });
    try {
      await createContentIdeaService(prisma).attachMedia(userId, workspaceId, projectId, draftId, [asset.id]);
    } catch (attachError) {
      await media.discardUnattached(userId, workspaceId, projectId, asset.id).catch(() => undefined);
      if (attachError instanceof AccessError) {
        return stampStudioState("invalid", attachError.message);
      }
      throw attachError;
    }
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return stampStudioState("success", "Файл прикреплён к черновику.");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function detachPlatformDraftMedia(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    const mediaId = readField(formData, "mediaId");
    await createContentIdeaService(prisma).detachMedia(userId, workspaceId, projectId, draftId, mediaId);
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return stampStudioState("success", "Медиа отвязано.");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function schedulePlatformDraft(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    const localDateTime = readField(formData, "localDateTime");
    const timezone = parseTimezone(readField(formData, "timezone") || "Europe/Moscow");
    const scheduledAt = localDateTime ? localDateTimeToUtc(localDateTime, timezone) : null;
    await createContentIdeaService(prisma).scheduleDraft(userId, workspaceId, projectId, draftId, scheduledAt);
    revalidatePath(`/app/multi-studio/${ideaId}`);
    revalidatePath("/app/calendar");
    return stampStudioState("success", scheduledAt ? "Материал запланирован." : "Расписание снято.");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function restorePlatformDraftVersion(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    const versionNumber = Number(readField(formData, "versionNumber"));
    if (!Number.isFinite(versionNumber)) {
      return stampStudioState("invalid", "Некорректный номер версии.");
    }
    await createContentIdeaService(prisma).restoreVersion(userId, workspaceId, projectId, draftId, versionNumber);
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return stampStudioState("success", `Восстановлена версия ${versionNumber}.`);
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function generatePlatformDraftAi(_prev: StudioFormState, formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    await createContentIdeaService(prisma).regenerateDraftFromIdea(userId, workspaceId, projectId, draftId);
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return stampStudioState("success", "Контент пересобран (шаблон / mock AI, без платных вызовов).");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}

export async function enqueuePlatformDraft(formData: FormData): Promise<StudioFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const projectId = readField(formData, "projectId");
    const draftId = readField(formData, "draftId");
    const ideaId = readField(formData, "ideaId");
    const publish = createPlatformDraftPublishService(prisma);
    const job = await publish.enqueue(userId, workspaceId, projectId, draftId);
    await publish.processJob(job.id);
    revalidatePath(`/app/multi-studio/${ideaId}`);
    revalidatePath("/app/calendar");
    return stampStudioState("success", "Материал поставлен в тестовую очередь площадки.");
  } catch (error) {
    if (error instanceof AccessError) {
      return stampStudioState("invalid", error.message);
    }
    throw error;
  }
}