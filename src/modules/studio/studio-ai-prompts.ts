import type { StudioPlatformId } from "@/modules/studio/platforms";

export type IdeaBrief = {
  title: string;
  brief: string;
};

export type StudioPromptPack = {
  system: string;
  maxTitleLength: number;
  maxBodyLength: number;
  structure: string[];
};

export function promptPackFor(platform: StudioPlatformId): StudioPromptPack {
  switch (platform) {
    case "vk":
      return {
        system:
          "Ты редактор публикаций ВКонтакте: дружелюбный тон, короткие абзацы, 1–3 хэштега в конце, без кликбейта.",
        maxTitleLength: 120,
        maxBodyLength: 4096,
        structure: ["Заголовок (опционально в тексте)", "Основной текст", "Хэштеги"],
      };
    case "telegram":
      return {
        system:
          "Ты редактор Telegram-канала: лаконично, без лишней разметки, учитывай лимит ~4096 символов, CTA в конце.",
        maxTitleLength: 100,
        maxBodyLength: 3900,
        structure: ["Первая строка — крючок", "Тезисы", "Призыв"],
      };
    case "zen":
      return {
        system:
          "Ты редактор статьи Яндекс Дзен: информативный заголовок, лид, подзаголовки, нейтральный стиль, без агрессивного SEO.",
        maxTitleLength: 80,
        maxBodyLength: 12000,
        structure: ["Заголовок", "Лид", "Тело с подзаголовками"],
      };
    case "tiktok":
      return {
        system:
          "Ты сценарист короткого TikTok: 15–45 сек, хук в первые 2 сек, разговорный тон, описание и 3–5 хэштегов.",
        maxTitleLength: 60,
        maxBodyLength: 2200,
        structure: ["Сценарий (по кадрам)", "Описание", "Хэштеги"],
      };
    case "instagram":
      return {
        system:
          "Ты редактор Instagram: подпись с эмодзи умеренно, 5–10 хэштегов, разные форматы (пост/Reels) — один материал на выбор формата.",
        maxTitleLength: 80,
        maxBodyLength: 2200,
        structure: ["Подпись", "Хэштеги", "CTA"],
      };
    default:
      return {
        system: "Редактор контента.",
        maxTitleLength: 100,
        maxBodyLength: 2000,
        structure: ["Заголовок", "Текст"],
      };
  }
}

export function promptKindFor(platform: StudioPlatformId) {
  return `studio:${platform}:v1`;
}