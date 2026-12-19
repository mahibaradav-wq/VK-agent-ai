import { defaultBodyJson, serializeBodyJson, type PlatformDraftBody } from "@/modules/studio/body-json";
import { promptPackFor, type IdeaBrief } from "@/modules/studio/studio-ai-prompts";
import type { StudioPlatformId } from "@/modules/studio/platforms";

function clip(text: string, max: number) {
  const trimmed = text.trim();
  if (trimmed.length <= max) {
    return trimmed;
  }
  return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

export type GeneratedDraftContent = {
  title: string;
  subtitle: string;
  body: string;
  bodyJson: string;
  promptKind: string;
};

export function generateDraftFromIdeaTemplate(
  platform: StudioPlatformId,
  idea: IdeaBrief,
): GeneratedDraftContent {
  const pack = promptPackFor(platform);
  const baseTitle = clip(idea.title, pack.maxTitleLength);
  const brief = idea.brief.trim();

  let bodyJson: PlatformDraftBody = defaultBodyJson(platform);
  let subtitle = "";
  let body = "";

  switch (platform) {
    case "vk": {
      const hashtags = ["#polka", "#контент"].slice(0, 3);
      bodyJson = { kind: "vk_wall_post", hashtags };
      body = clip(`${brief}\n\n${hashtags.join(" ")}`, pack.maxBodyLength);
      break;
    }
    case "telegram": {
      bodyJson = { kind: "telegram_channel", parseMode: "plain", disableLinkPreview: false };
      body = clip(`${brief}\n\n— подписывайтесь на обновления`, pack.maxBodyLength);
      break;
    }
    case "zen": {
      const lead = clip(brief.split(/\n/)[0] ?? brief, 240);
      subtitle = "Черновик для Дзена";
      bodyJson = { kind: "zen_article", lead, coverAlt: baseTitle, exportMarkdown: true };
      body = clip(`## Введение\n\n${brief}\n\n## Основная часть\n\n(дополните факты и примеры)`, pack.maxBodyLength);
      break;
    }
    case "tiktok": {
      const script = `0–2с: хук — ${clip(idea.title, 80)}\n3–15с: суть — ${clip(brief, 400)}\n16–30с: вывод и призыв`;
      const hashtags = ["fyp", "content", "polka"];
      bodyJson = {
        kind: "tiktok_short",
        script,
        description: clip(brief, 300),
        hashtags,
        coverAlt: baseTitle,
      };
      body = clip(`${script}\n\n---\n${brief}`, pack.maxBodyLength);
      subtitle = "Сценарий TikTok";
      break;
    }
    case "instagram": {
      const hashtags = ["polka", "social", "creator"];
      bodyJson = {
        kind: "instagram",
        format: "post",
        caption: clip(brief, 1800),
        hashtags,
        coverAlt: baseTitle,
      };
      body = clip(`${brief}\n\n#${hashtags.join(" #")}`, pack.maxBodyLength);
      subtitle = "Подпись Instagram";
      break;
    }
  }

  return {
    title: baseTitle,
    subtitle,
    body,
    bodyJson: serializeBodyJson(bodyJson),
    promptKind: `studio:${platform}:template`,
  };
}