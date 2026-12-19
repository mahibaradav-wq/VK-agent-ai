import { isLivePublishPlatform, previewPlatforms } from "@/modules/posts/platforms";

export const studioPlatformOrder = ["vk", "telegram", "zen", "tiktok", "instagram"] as const;

export type StudioPlatformId = (typeof studioPlatformOrder)[number];

export type StudioPlatformMeta = {
  id: StudioPlatformId;
  label: string;
  contentType: string;
  livePublish: boolean;
  integration: "official" | "manual_export" | "pending_approval";
  hint: string;
};

export const studioPlatforms: StudioPlatformMeta[] = [
  {
    id: "vk",
    label: "ВКонтакте",
    contentType: "wall_post",
    livePublish: true,
    integration: "official",
    hint: "Текст и медиа для стены сообщества. Живая отправка — через существующую очередь постов или тестовый режим.",
  },
  {
    id: "telegram",
    label: "Telegram",
    contentType: "channel_post",
    livePublish: true,
    integration: "official",
    hint: "Пост канала с учётом лимита Telegram.",
  },
  {
    id: "zen",
    label: "Яндекс Дзен",
    contentType: "article",
    livePublish: false,
    integration: "manual_export",
    hint: "Подготовка статьи и экспорт для ручной публикации. Публичный API Дзена для сторонних SaaS ограничен.",
  },
  {
    id: "tiktok",
    label: "TikTok",
    contentType: "short_video",
    livePublish: false,
    integration: "pending_approval",
    hint: "Сценарий, описание и обложка. Direct Post требует одобрения приложения TikTok Content Posting API.",
  },
  {
    id: "instagram",
    label: "Instagram",
    contentType: "feed_post",
    livePublish: false,
    integration: "pending_approval",
    hint: "Пост/Reels/Stories: подготовка и предпросмотр. Graph API — только профессиональные аккаунты и разрешения Meta.",
  },
];

export function isStudioPlatform(platform: string): platform is StudioPlatformId {
  return studioPlatformOrder.includes(platform as StudioPlatformId);
}

export function studioPlatformMeta(platform: string) {
  return studioPlatforms.find((item) => item.id === platform) ?? null;
}

export function studioPlatformLive(platform: string) {
  return isLivePublishPlatform(platform) && studioPlatforms.some((item) => item.id === platform && item.livePublish);
}

export function allPreviewPlatformIds() {
  return [...previewPlatforms.map((item) => item.id), "zen", "tiktok", "instagram"] as const;
}