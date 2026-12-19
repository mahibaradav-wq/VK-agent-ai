export type VkDraftBody = {
  kind: "vk_wall_post";
  hashtags: string[];
};

export type TelegramDraftBody = {
  kind: "telegram_channel";
  parseMode: "plain" | "html";
  disableLinkPreview: boolean;
};

export type ZenDraftBody = {
  kind: "zen_article";
  lead: string;
  coverAlt: string;
  exportMarkdown: boolean;
};

export type TikTokDraftBody = {
  kind: "tiktok_short";
  script: string;
  description: string;
  hashtags: string[];
  coverAlt: string;
};

export type InstagramDraftBody = {
  kind: "instagram";
  format: "post" | "carousel" | "reels" | "stories";
  caption: string;
  hashtags: string[];
  coverAlt: string;
};

export type PlatformDraftBody =
  | VkDraftBody
  | TelegramDraftBody
  | ZenDraftBody
  | TikTokDraftBody
  | InstagramDraftBody;

export function defaultBodyJson(platform: string): PlatformDraftBody {
  switch (platform) {
    case "vk":
      return { kind: "vk_wall_post", hashtags: [] };
    case "telegram":
      return { kind: "telegram_channel", parseMode: "plain", disableLinkPreview: false };
    case "zen":
      return { kind: "zen_article", lead: "", coverAlt: "", exportMarkdown: true };
    case "tiktok":
      return { kind: "tiktok_short", script: "", description: "", hashtags: [], coverAlt: "" };
    case "instagram":
      return { kind: "instagram", format: "post", caption: "", hashtags: [], coverAlt: "" };
    default:
      return { kind: "vk_wall_post", hashtags: [] };
  }
}

export function parseBodyJson(raw: string): PlatformDraftBody {
  try {
    const parsed = JSON.parse(raw) as PlatformDraftBody;
    if (parsed && typeof parsed === "object" && "kind" in parsed) {
      return parsed;
    }
  } catch {
    /* fall through */
  }
  return { kind: "vk_wall_post", hashtags: [] };
}

export function serializeBodyJson(body: PlatformDraftBody) {
  return JSON.stringify(body);
}