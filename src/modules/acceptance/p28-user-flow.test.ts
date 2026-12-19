import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { localDateTimeToUtc } from "@/modules/calendar/timezone";
import { createCalendarService } from "@/modules/calendar/calendar-service";
import { createMediaService } from "@/modules/media/media-service";
import { parseBodyJson } from "@/modules/studio/body-json";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { studioPlatformOrder } from "@/modules/studio/platforms";
import { prisma } from "@/server/db/prisma";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";
import type { DraftAdapterRegistry } from "@/server/social/draft-adapter-types";
import { createLocalStorage } from "@/server/storage/local-storage";
import { assertAcceptanceEnvironment } from "@/server/acceptance/env-guard";

import { expectAccess, PNG_1X1, registerOwner } from "./helpers";

const ideas = createContentIdeaService(prisma);
const calendar = createCalendarService(prisma);

describe("P2.8 complete user acceptance flow", () => {
  it("covers idea, five drafts, versions, media, calendar, queue, export, and isolation of failure", async () => {
    assertAcceptanceEnvironment({
      ...process.env,
      SOCIAL_PUBLISH_LIVE: process.env.SOCIAL_PUBLISH_LIVE ?? "false",
      AI_LIVE_ENABLED: process.env.AI_LIVE_ENABLED ?? "false",
    });

    const owner = await registerOwner("flow");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Полный поток P2.8",
      brief: "Пять независимых площадок без живой публикации.",
    });
    expect(idea.drafts).toHaveLength(5);
    expect(idea.drafts.map((draft) => draft.platform).sort()).toEqual([...studioPlatformOrder].sort());

    const byPlatform = Object.fromEntries(idea.drafts.map((draft) => [draft.platform, draft]));
    for (const platform of studioPlatformOrder) {
      const draft = byPlatform[platform]!;
      await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, draft.id, {
        title: `${platform} edited`,
        body: `${platform} independent body`,
      });
    }

    const vk = byPlatform.vk!;
    const firstVk = ideas.getCurrentVersion(
      (await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id)).drafts.find(
        (draft) => draft.platform === "vk",
      )!,
    );
    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
      title: "vk second",
      body: "vk second body",
    });
    const restored = await ideas.restoreVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, firstVk!.number);
    expect(restored.title).toBe("vk edited");
    expect(restored.promptKind).toBe(`restore:v${firstVk!.number}`);

    const telegramAfterVk = ideas.getCurrentVersion(
      (await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id)).drafts.find(
        (draft) => draft.platform === "telegram",
      )!,
    );
    expect(telegramAfterVk?.title).toBe("telegram edited");

    const root = await mkdtemp(path.join(os.tmpdir(), "p28-media-"));
    const media = createMediaService(prisma, createLocalStorage(root));
    const uploaded = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "pixel.png",
      declaredType: "image/png",
      bytes: PNG_1X1,
    });
    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, [uploaded.id]);
    const readable = await media.assertReadable(owner.userId, owner.workspaceId, owner.projectId, uploaded.id);
    expect(readable.projectId).toBe(owner.projectId);
    await ideas.detachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, uploaded.id);
    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, [uploaded.id]);

    const slot = new Date(Date.now() + 3 * 86_400_000);
    const later = new Date(Date.now() + 4 * 86_400_000);
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, vk.id, slot);
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, vk.id, later);
    const scheduled = await prisma.platformDraft.findUniqueOrThrow({ where: { id: vk.id } });
    expect(scheduled.status).toBe("scheduled");
    expect(scheduled.scheduledAt?.toISOString()).toBe(later.toISOString());

    const from = new Date(later.getTime() - 86_400_000);
    const to = new Date(later.getTime() + 86_400_000);
    const vkEvents = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      platform: "vk",
      timezone: "Europe/Moscow",
    });
    expect(
      vkEvents.some((event) => event.kind === "platform_draft" && "draftId" in event && event.draftId === vk.id),
    ).toBe(true);
    expect(vkEvents.every((event) => event.platforms.includes("vk"))).toBe(true);
    const zenEvents = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      platform: "zen",
      timezone: "Europe/Moscow",
    });
    expect(zenEvents.some((event) => "draftId" in event && event.draftId === vk.id)).toBe(false);

    const publish = createPlatformDraftPublishService(prisma, createDefaultDraftAdapters());
    const vkJob = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    const duplicate = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    expect(duplicate.id).toBe(vkJob.id);
    const processed = await publish.processJob(vkJob.id);
    expect(processed?.status).toBe("completed");
    expect(processed?.externalId).toMatch(/^simulated:vk:/);
    const vkAfter = await prisma.platformDraft.findUniqueOrThrow({ where: { id: vk.id } });
    expect(vkAfter.status).toBe("requires_manual_publishing");
    expect(vkAfter.status).not.toBe("published");

    const zen = byPlatform.zen!;
    const zenJob = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, zen.id);
    const zenProcessed = await publish.processJob(zenJob.id);
    expect(zenProcessed?.externalId).toMatch(/^manual-export:zen:/);
    const zenAfter = await prisma.platformDraft.findUniqueOrThrow({ where: { id: zen.id } });
    expect(zenAfter.status).toBe("requires_manual_publishing");

    const loaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    for (const draft of loaded.drafts) {
      const version = ideas.getCurrentVersion(draft)!;
      const body = parseBodyJson(version.bodyJson, draft.platform);
      expect(body.kind).toBeTruthy();
      expect(version.body.length).toBeGreaterThan(0);
    }

    let attempts = 0;
    const failingVk: DraftAdapterRegistry = {
      get(platform) {
        if (platform !== "vk") {
          return createDefaultDraftAdapters().get(platform);
        }
        return {
          platform,
          integrationMode: "simulated",
          async publishDraft() {
            attempts += 1;
            return { kind: "permanent_failure", code: "vk_down", message: "simulated vk failure" };
          },
        };
      },
    };
    const isolated = createPlatformDraftPublishService(prisma, failingVk);
    const telegram = byPlatform.telegram!;
    const failIdea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Изоляция ошибки",
      brief: "Падение VK не должно портить Telegram.",
    });
    const failVk = failIdea.drafts.find((draft) => draft.platform === "vk")!;
    const failTg = failIdea.drafts.find((draft) => draft.platform === "telegram")!;
    const failJob = await isolated.enqueue(owner.userId, owner.workspaceId, owner.projectId, failVk.id);
    const failed = await isolated.processJob(failJob.id);
    expect(failed?.status).toBe("failed");
    expect(attempts).toBe(1);
    const tgDraft = await prisma.platformDraft.findUniqueOrThrow({ where: { id: failTg.id } });
    expect(tgDraft.status).toBe("draft");
    const tgJob = await isolated.enqueue(owner.userId, owner.workspaceId, owner.projectId, failTg.id);
    const tgProcessed = await isolated.processJob(tgJob.id);
    expect(tgProcessed?.status).toBe("completed");
    expect((await prisma.platformDraft.findUniqueOrThrow({ where: { id: failTg.id } })).status).toBe(
      "requires_manual_publishing",
    );
    expect(telegram.id).toBeTruthy();
  });

  it("rejects invalid schedule input, missing media, and empty draft text", async () => {
    const owner = await registerOwner("neg-flow");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Негатив",
      brief: "проверка ошибок",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;

    expect(() => localDateTimeToUtc("not-a-date", "Europe/Moscow")).toThrow(/дату и время/);
    await expectAccess(
      ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, vk.id, new Date("invalid")),
      400,
    );
    await expectAccess(
      ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, ["missing-media-id"]),
      404,
    );
    await expectAccess(
      ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, { title: "", body: "x" }),
      400,
    );
    await expectAccess(
      ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, { title: "", brief: "x" }),
      400,
    );
  });
});
