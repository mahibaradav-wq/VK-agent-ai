"use server";

import { revalidatePath } from "next/cache";

import { auth } from "@/auth";
import { AccessError } from "@/modules/access/permissions";
import { createSocialService } from "@/modules/social/social-service";
import { prisma } from "@/server/db/prisma";

export type SocialFormState = {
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

function requireProjectId(formData: FormData) {
  const projectId = readField(formData, "projectId");
  if (!projectId) {
    throw new AccessError(400, "Сначала выберите проект.");
  }
  return projectId;
}

function revalidateSocial() {
  revalidatePath("/app/social-accounts");
  revalidatePath("/app/posts");
  revalidatePath("/app/queue");
  revalidatePath("/app/watch");
  revalidatePath("/app/ideas");
  revalidatePath("/app/connections");
}

export async function createSetupAccount(_prev: SocialFormState, formData: FormData): Promise<SocialFormState> {
  try {
    const account = await createSocialService(prisma).createRequiresSetup(
      await requireUserId(),
      readField(formData, "workspaceId"),
      {
        platform: readField(formData, "platform"),
        displayName: readField(formData, "displayName"),
        projectId: requireProjectId(formData),
        password: readField(formData, "password"),
      },
    );
    revalidateSocial();
    return {
      status: "success",
      message: `Аккаунт ${account.platform} создан со статусом ${account.status}. Публикация без токена не имитируется.`,
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось создать аккаунт.";
    return { status: "invalid", message };
  }
}

export async function connectVk(_prev: SocialFormState, formData: FormData): Promise<SocialFormState> {
  try {
    const account = await createSocialService(prisma).connectVk(
      await requireUserId(),
      readField(formData, "workspaceId"),
      {
        token: readField(formData, "communityToken"),
        photoToken: readField(formData, "photoToken"),
        source: readField(formData, "source"),
        displayName: readField(formData, "displayName"),
        projectId: requireProjectId(formData),
        accountId: readField(formData, "accountId") || undefined,
        password: readField(formData, "password"),
      },
    );
    revalidateSocial();
    return {
      status: "success",
      message: account.capabilities.some((item) => item.name === "publish_carousel" && item.enabled)
        ? `ВКонтакте подключено как ${account.displayName}. Ключ сохранён в зашифрованном виде. Текст и картинка уйдут одним wall.post с вложением photo, не файлом.`
        : `ВКонтакте подключено как ${account.displayName}. Ключ сообщества пишет текст. Картинка из Студии уйдёт в Telegram; во ВК скачайте JPEG и выложите пост вручную, пока нет ключа админа с photos.getWallUploadServer.`,
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось подключить ВКонтакте.";
    return { status: "invalid", message };
  }
}

export async function connectTelegram(_prev: SocialFormState, formData: FormData): Promise<SocialFormState> {
  try {
    const account = await createSocialService(prisma).connectTelegram(
      await requireUserId(),
      readField(formData, "workspaceId"),
      {
        token: readField(formData, "botToken"),
        chatId: readField(formData, "chatId"),
        displayName: readField(formData, "displayName"),
        projectId: requireProjectId(formData),
        accountId: readField(formData, "accountId") || undefined,
        password: readField(formData, "password"),
      },
    );
    revalidateSocial();
    return {
      status: "success",
      message: `Telegram подключён как ${account.displayName}. Токен сохранён в зашифрованном виде и не отдаётся в браузер.`,
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось подключить Telegram.";
    return { status: "invalid", message };
  }
}

export async function bindTelegramChannel(_prev: SocialFormState, formData: FormData): Promise<SocialFormState> {
  try {
    const account = await createSocialService(prisma).bindTelegramChannel(
      await requireUserId(),
      readField(formData, "workspaceId"),
      {
        accountId: readField(formData, "accountId"),
        chatId: readField(formData, "chatId"),
        projectId: requireProjectId(formData),
        password: readField(formData, "password"),
      },
    );
    revalidateSocial();
    return {
      status: "success",
      message: `Канал привязан: ${account.displayName}. Посты уходят туда через бота, токен повторно не нужен.`,
    };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось привязать канал Telegram.";
    return { status: "invalid", message };
  }
}

export async function disconnectSocial(_prev: SocialFormState, formData: FormData): Promise<SocialFormState> {
  try {
    await createSocialService(prisma).disconnect(
      await requireUserId(),
      readField(formData, "workspaceId"),
      readField(formData, "accountId"),
    );
    revalidateSocial();
    return { status: "success", message: "Аккаунт отключён, токен удалён." };
  } catch (error) {
    const message = error instanceof AccessError ? error.message : "Не удалось отключить аккаунт.";
    return { status: "invalid", message };
  }
}
