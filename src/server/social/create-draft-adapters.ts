import { isSocialPublishLiveEnabled } from "@/server/social/publish-live-guard";
import { studioPlatformLive } from "@/modules/studio/platforms";
import type { DraftPublishAdapter, DraftAdapterRegistry } from "@/server/social/draft-adapter-types";

function manualExportAdapter(platform: string): DraftPublishAdapter {
  return {
    platform,
    integrationMode: "manual_export",
    async publishDraft(input) {
      return {
        kind: "success",
        externalId: `manual-export:${platform}:${input.draftId}:${input.draftVersionId}`,
      };
    },
  };
}

function simulatedLiveAdapter(platform: string): DraftPublishAdapter {
  return {
    platform,
    integrationMode: "simulated",
    async publishDraft(input) {
      if (isSocialPublishLiveEnabled() && studioPlatformLive(platform)) {
        return {
          kind: "permanent_failure",
          code: "use_main_studio_for_live",
          message:
            "Живая публикация из мульти-студии для VK/Telegram не подключена. Используйте основную студию постов или оставьте SOCIAL_PUBLISH_LIVE выключенным.",
        };
      }
      return {
        kind: "success",
        externalId: `simulated:${platform}:${input.draftId}`,
      };
    },
  };
}

export function createDefaultDraftAdapters(): DraftAdapterRegistry {
  const adapters: DraftPublishAdapter[] = [
    simulatedLiveAdapter("vk"),
    simulatedLiveAdapter("telegram"),
    manualExportAdapter("zen"),
    {
      platform: "tiktok",
      integrationMode: "manual_export",
      async publishDraft(input) {
        return {
          kind: "success",
          externalId: `manual-tiktok:${input.draftId}`,
        };
      },
    },
    manualExportAdapter("instagram"),
  ];
  const map = new Map(adapters.map((item) => [item.platform, item]));
  return {
    get(platform: string) {
      const adapter = map.get(platform);
      if (!adapter) {
        return {
          platform,
          integrationMode: "manual_export" as const,
          async publishDraft() {
            return {
              kind: "permanent_failure",
              code: "integration_not_configured",
              message: `Площадка ${platform} не настроена.`,
            };
          },
        };
      }
      return adapter;
    },
  };
}