"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { auth } from "@/auth";
import { AccessError } from "@/modules/access/permissions";
import { parseBodyJson } from "@/modules/studio/body-json";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { prisma } from "@/server/db/prisma";

export type StudioFormState = {
  status: "idle" | "invalid" | "success";
  message: string;
};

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
      return { status: "invalid", message: error.message };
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
    const bodyJsonRaw = readField(formData, "bodyJson");
    const bodyJson = bodyJsonRaw ? parseBodyJson(bodyJsonRaw) : undefined;

    await createContentIdeaService(prisma).updateDraftVersion(userId, workspaceId, projectId, draftId, {
      title,
      subtitle,
      body,
      bodyJson,
      status: "in_editing",
    });
    revalidatePath(`/app/multi-studio/${ideaId}`);
    return { status: "success", message: "Черновик сохранён." };
  } catch (error) {
    if (error instanceof AccessError) {
      return { status: "invalid", message: error.message };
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
    return { status: "success", message: "Материал пересобран по шаблону площадки (без платного AI)." };
  } catch (error) {
    if (error instanceof AccessError) {
      return { status: "invalid", message: error.message };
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
    return { status: "success", message: "Материал поставлен в тестовую очередь площадки." };
  } catch (error) {
    if (error instanceof AccessError) {
      return { status: "invalid", message: error.message };
    }
    throw error;
  }
}