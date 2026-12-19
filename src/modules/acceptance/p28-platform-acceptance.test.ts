import { describe, expect, it } from "vitest";

import { parseBodyJson } from "@/modules/studio/body-json";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { promptPackFor } from "@/modules/studio/studio-ai-prompts";
import { studioPlatformMeta, studioPlatformOrder, type StudioPlatformId } from "@/modules/studio/platforms";
import { prisma } from "@/server/db/prisma";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";

import { registerOwner } from "./helpers";

const ideas = createContentIdeaService(prisma);
const publish = createPlatformDraftPublishService(prisma, createDefaultDraftAdapters());

const expectedKind: Record<StudioPlatformId, string> = {
  vk: "vk_wall_post",
  telegram: "telegram_channel",
  zen: "zen_article",
  tiktok: "tiktok_short",
  instagram: "instagram",
};

describe("P2.8 five-platform acceptance", () => {
  for (const platform of studioPlatformOrder) {
    it(`accepts independent ${platform} editor, fields, versions, export, calendar status, and queue honesty`, async () => {
      const owner = await registerOwner(`plat-${platform}`);
      const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
        title: `Площадка ${platform}`,
        brief: `Независимый сценарий ${platform}`,
      });
      const draft = idea.drafts.find((item) => item.platform === platform)!;
      const meta = studioPlatformMeta(platform)!;
      expect(draft.contentType).toBe(meta.contentType);
      expect(idea.drafts.filter((item) => item.platform !== platform)).toHaveLength(4);

      const version = ideas.getCurrentVersion(draft)!;
      const body = parseBodyJson(version.bodyJson, platform);
      expect(body.kind).toBe(expectedKind[platform]);
      const pack = promptPackFor(platform);
      expect(version.body.length).toBeLessThanOrEqual(pack.maxBodyLength);
      expect(version.title.length).toBeLessThanOrEqual(pack.maxTitleLength);

      const edited = await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, draft.id, {
        title: `${platform} title`,
        subtitle: `${platform} subtitle`,
        body: `${platform} body for export`,
      });
      expect(edited.number).toBeGreaterThan(version.number);
      const versions = await ideas.listVersions(owner.userId, owner.workspaceId, owner.projectId, draft.id);
      expect(versions.length).toBeGreaterThanOrEqual(2);

      const restored = await ideas.restoreVersion(
        owner.userId,
        owner.workspaceId,
        owner.projectId,
        draft.id,
        version.number,
      );
      expect(restored.body).toBe(version.body);

      const slot = new Date(Date.now() + 2 * 86_400_000);
      const scheduled = await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, draft.id, slot);
      expect(scheduled.status).toBe("scheduled");

      const adapter = createDefaultDraftAdapters().get(platform);
      expect(["simulated", "manual_export"]).toContain(adapter.integrationMode);
      expect(adapter.integrationMode).not.toBe("live");

      const job = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, draft.id);
      const processed = await publish.processJob(job.id);
      expect(processed?.status).toBe("completed");
      const after = await prisma.platformDraft.findUniqueOrThrow({ where: { id: draft.id } });
      expect(after.status).toBe("requires_manual_publishing");
      expect(after.status).not.toBe("published");
      if (platform === "vk" || platform === "telegram") {
        expect(processed?.externalId).toMatch(new RegExp(`^simulated:${platform}:`));
        expect(meta.livePublish).toBe(true);
      } else {
        expect(processed?.externalId).toMatch(/manual/);
        expect(meta.livePublish).toBe(false);
      }
    });
  }

  it("records a platform failure without marking the draft published", async () => {
    const owner = await registerOwner("plat-fail");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Ошибка площадки",
      brief: "честный статус",
    });
    const instagram = idea.drafts.find((draft) => draft.platform === "instagram")!;
    const failing = createPlatformDraftPublishService(prisma, {
      get(platform) {
        return {
          platform,
          integrationMode: "manual_export",
          async publishDraft() {
            return { kind: "permanent_failure", code: "export_blocked", message: "manual path failed" };
          },
        };
      },
    });
    const job = await failing.enqueue(owner.userId, owner.workspaceId, owner.projectId, instagram.id);
    const processed = await failing.processJob(job.id);
    expect(processed?.status).toBe("failed");
    expect(processed?.lastError).toMatch(/export_blocked/);
    expect((await prisma.platformDraft.findUniqueOrThrow({ where: { id: instagram.id } })).status).toBe("failed");
  });
});
