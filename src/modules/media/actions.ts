"use server";

import { revalidatePath } from "next/cache";

import { auth } from "@/auth";
import { AccessError } from "@/modules/access/permissions";
import { getAppContext } from "@/modules/access/app-context";
import { createMediaService } from "@/modules/media/media-service";
import { prisma } from "@/server/db/prisma";
import { storage } from "@/server/storage";

export type MediaFormState = {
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

export async function uploadMedia(_prev: MediaFormState, formData: FormData): Promise<MediaFormState> {
  try {
    const file = formData.get("file");
    if (!(file instanceof File) || file.size === 0) {
      return { status: "invalid", message: "Выберите файл изображения." };
    }

    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const { activeMembership, activeProject } = await getAppContext(userId);
    if (!activeMembership || activeMembership.workspaceId !== workspaceId) {
      throw new AccessError(403, "Нет доступа к этому рабочему пространству.");
    }
    if (!activeProject) {
      return { status: "invalid", message: "Сначала выберите активный проект." };
    }
    const formProjectId = readField(formData, "projectId");
    if (formProjectId && formProjectId !== activeProject.id) {
      throw new AccessError(403, "Выбранный проект не совпадает с активным.");
    }
    await createMediaService(prisma, storage).upload(userId, workspaceId, activeProject.id, {
      filename: file.name,
      declaredType: file.type,
      bytes: new Uint8Array(await file.arrayBuffer()),
    });
    revalidatePath("/app/media");
    revalidatePath("/app/posts");
    return { status: "success", message: "Файл загружен в медиатеку." };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось загрузить файл.";
    return { status: "invalid", message };
  }
}
