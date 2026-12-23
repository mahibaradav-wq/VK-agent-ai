"use server";

import { revalidatePath } from "next/cache";

import { auth } from "@/auth";
import { AccessError } from "@/modules/access/permissions";
import { persistStudioDraftFromForm } from "@/modules/posts/studio-draft";
import { createPublishService } from "@/modules/publishing/publish-service";
import { publishNowMessage } from "@/modules/publishing/summary";
import { prisma } from "@/server/db/prisma";

export type PublishFormState = {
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

function revalidatePublish(postId?: string) {
  revalidatePath("/app/queue");
  revalidatePath("/app/posts");
  revalidatePath("/app/calendar");
  revalidatePath("/app/studio");
  revalidatePath("/app/ideas");
  revalidatePath("/app/products");
  if (postId) {
    revalidatePath(`/app/posts/${postId}`);
  }
}

export async function publishNowPost(_prev: PublishFormState, formData: FormData): Promise<PublishFormState> {
  const postId = readField(formData, "postId");
  try {
    const userId = await requireUserId();
    await persistStudioDraftFromForm(userId, formData);
    const job = await createPublishService(prisma).publishNow(
      userId,
      readField(formData, "workspaceId"),
      postId,
    );
    revalidatePublish(postId);
    return publishNowMessage(job);
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось опубликовать сейчас.";
    return { status: "invalid", message };
  }
}

export async function enqueuePost(_prev: PublishFormState, formData: FormData): Promise<PublishFormState> {
  const postId = readField(formData, "postId");
  try {
    const job = await createPublishService(prisma).enqueue(
      await requireUserId(),
      readField(formData, "workspaceId"),
      postId,
    );
    revalidatePublish(postId);
    return {
      status: "success",
      message: `Задача ${job.status === "pending" ? "поставлена в очередь" : job.status}. Успешные цели повторно не отправляются.`,
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось поставить публикацию в очередь.";
    return { status: "invalid", message };
  }
}

function readBoolField(formData: FormData, name: string) {
  const value = readField(formData, name);
  return value === "1" || value === "true" || value === "on";
}

export async function authorizeManualResendPost(
  _prev: PublishFormState,
  formData: FormData,
): Promise<PublishFormState> {
  const postId = readField(formData, "postId");
  try {
    const userId = await requireUserId();
    const result = await createPublishService(prisma).authorizeManualResend(userId, readField(formData, "workspaceId"), {
      targetId: readField(formData, "targetId"),
      publishAttemptId: readField(formData, "publishAttemptId"),
      checkedPlatformAbsence: readBoolField(formData, "checkedPlatformAbsence"),
      acknowledgeDuplicateRisk: readBoolField(formData, "acknowledgeDuplicateRisk"),
    });
    revalidatePublish(postId);
    return {
      status: "success",
      message: `Повтор для ${result.platform} разрешён. Поставьте публикацию в очередь — отправится только разрешённая цель.`,
    };
  } catch (error) {
    const message =
      error instanceof AccessError ? error.message : "Не удалось разрешить повторную отправку.";
    return { status: "invalid", message };
  }
}

export async function confirmManualVkPost(_prev: PublishFormState, formData: FormData): Promise<PublishFormState> {
  const postId = readField(formData, "postId");
  try {
    await createPublishService(prisma).confirmManualVk(
      await requireUserId(),
      readField(formData, "workspaceId"),
      postId,
    );
    revalidatePublish(postId);
    return {
      status: "success",
      message: "ВКонтакте отмечен как выложенный вручную. Стенку VK API больше не трогаем.",
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось отметить ручную выкладку ВК.";
    return { status: "invalid", message };
  }
}

export async function processDueJobs(_prev: PublishFormState, formData: FormData): Promise<PublishFormState> {
  try {
    const userId = await requireUserId();
    const workspaceId = readField(formData, "workspaceId");
    const publishing = createPublishService(prisma);
    const { due, processed } = await publishing.runWorkspaceQueue(userId, workspaceId, `ui:${userId}`);
    revalidatePublish();
    return {
      status: "success",
      message: `Планировщик: ${due.length} по расписанию. Обработано задач: ${processed.filter((item) => !item.skipped).length}.`,
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось обработать очередь.";
    return { status: "invalid", message };
  }
}
