export const vkUnavailableMessage =
  "Публикация во ВКонтакте недоступна: подключите ключ доступа сообщества с правом «Стена». Сервисный ключ приложения и пароль не подходят.";

export const previewPlatforms = [
  {
    id: "telegram",
    label: "Telegram",
    live: true,
    hint: "Собственный шаблон предпросмотра, не клиент Telegram.",
  },
  {
    id: "vk",
    label: "ВКонтакте",
    live: true,
    hint: "Стена сообщества через wall.post. Текст — ключ клуба. Нативное фото — ключ админа (photos.getWallUploadServer). Без него картинку скачиваете и кладёте во ВК вручную.",
  },
  {
    id: "zen",
    label: "Яндекс Дзен",
    live: false,
    hint: "Мульти-студия: подготовка и экспорт. Прямая публикация через API недоступна в этом проекте.",
  },
  {
    id: "tiktok",
    label: "TikTok",
    live: false,
    hint: "Мульти-студия: сценарий и метаданные. Direct Post только после одобрения TikTok API.",
  },
  {
    id: "instagram",
    label: "Instagram",
    live: false,
    hint: "Мульти-студия: подготовка постов/Reels. Graph API требует бизнес-аккаунт и OAuth Meta.",
  },
] as const;

export type PreviewPlatformId = (typeof previewPlatforms)[number]["id"];

export type LivePreviewPlatformId = Extract<PreviewPlatformId, "telegram" | "vk">;

export function isLivePublishPlatform(platform: string) {
  return previewPlatforms.some((item) => item.id === platform && item.live);
}

export function parsePlatforms(values: string[]): LivePreviewPlatformId[] {
  const allowed = new Set<LivePreviewPlatformId>(
    previewPlatforms.filter((item) => item.live).map((item) => item.id as LivePreviewPlatformId),
  );
  return [...new Set(values.filter((value): value is LivePreviewPlatformId => allowed.has(value as LivePreviewPlatformId)))];
}

export function parseStoredPlatforms(value: string) {
  return parsePlatforms(value.split(/[,\s]+/).map((item) => item.trim()).filter(Boolean));
}

export function defaultPublishPlatforms(selected?: string[]) {
  const parsed = parsePlatforms(selected ?? []);
  return parsed.length ? parsed : (["telegram", "vk"] as LivePreviewPlatformId[]);
}
