import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createCalendarService } from "@/modules/calendar/calendar-service";
import { localDateTimeToUtc } from "@/modules/calendar/timezone";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createPostService } from "@/modules/posts/post-service";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const ideas = createContentIdeaService(prisma);
const calendar = createCalendarService(prisma);
const posts = createPostService(prisma);

function email(label: string) {
  return `cal-draft.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function registerOwner(label: string) {
  const address = email(label);
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address.trim().toLowerCase() },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

describe("calendar platform drafts", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("lists all five scheduled drafts with correct Moscow timezone and platform filter", async () => {
    const owner = await registerOwner("five-slots");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Календарь P2.5",
      brief: "пять слотов",
    });
    const slotLocal = "2026-11-20T14:30";
    const scheduledAt = localDateTimeToUtc(slotLocal, "Europe/Moscow");
    expect(scheduledAt.toISOString()).toBe("2026-11-20T11:30:00.000Z");

    for (const draft of idea.drafts) {
      await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, draft.id, scheduledAt);
    }

    const from = new Date("2026-11-18T00:00:00.000Z");
    const to = new Date("2026-11-22T00:00:00.000Z");
    const all = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
    });
    const draftEvents = all.filter((e) => e.kind === "platform_draft");
    expect(draftEvents).toHaveLength(5);
    expect(draftEvents.every((e) => e.viewDay === "2026-11-20")).toBe(true);
    expect(draftEvents.every((e) => e.displayTime.includes("14:30"))).toBe(true);

    const tiktokOnly = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
      platform: "tiktok",
    });
    expect(tiktokOnly).toHaveLength(1);
    const tiktokEvent = tiktokOnly[0];
    expect(tiktokEvent?.platforms).toEqual(["tiktok"]);
    expect(tiktokEvent?.kind).toBe("platform_draft");
    if (tiktokEvent?.kind === "platform_draft") {
      expect(tiktokEvent.ideaId).toBe(idea.id);
      expect(tiktokEvent.draftId).toBe(idea.drafts.find((d) => d.platform === "tiktok")!.id);
    }

    const zenOnly = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
      platform: "zen",
    });
    expect(zenOnly).toHaveLength(1);
    expect(zenOnly[0]?.kind).toBe("platform_draft");
  });

  it("does not leak scheduled drafts across projects and supports unschedule", async () => {
    const owner = await registerOwner("proj-filter");
    const project2 = await projects.create(owner.userId, owner.workspaceId, { name: "Другой проект" });
    const idea1 = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Проект 1",
      brief: "a",
    });
    const idea2 = await ideas.createIdea(owner.userId, owner.workspaceId, project2.id, {
      title: "Проект 2",
      brief: "b",
    });
    const when = localDateTimeToUtc("2026-11-25T10:00", "Europe/Moscow");
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, idea1.drafts[0]!.id, when);
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, project2.id, idea2.drafts[0]!.id, when);

    const from = new Date("2026-11-24T00:00:00.000Z");
    const to = new Date("2026-11-26T00:00:00.000Z");
    const p1 = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
    });
    const p1Drafts = p1.filter((e) => e.kind === "platform_draft");
    expect(p1Drafts).toHaveLength(1);
    const p1Draft = p1Drafts[0];
    if (p1Draft?.kind === "platform_draft") {
      expect(p1Draft.ideaId).toBe(idea1.id);
    }
    expect(p1Draft?.projectId).toBe(owner.projectId);

    const draftId = idea1.drafts[0]!.id;
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, draftId, null);
    const afterClear = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
    });
    expect(afterClear.filter((e) => e.kind === "platform_draft")).toHaveLength(0);
  });

  it("excludes unrelated scheduled posts when filtering by studio-only platform", async () => {
    const owner = await registerOwner("mixed-filter");
    const post = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "VK пост");
    await posts.saveDraft(owner.userId, owner.workspaceId, post.id, {
      title: "VK пост",
      body: "текст",
      platforms: ["vk"],
      mediaIds: [],
    });
    await calendar.schedule(owner.userId, owner.workspaceId, post.id, {
      localDateTime: "2026-12-01T12:00",
      timezone: "Europe/Moscow",
    });

    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "TikTok слот",
      brief: "b",
    });
    const tiktok = idea.drafts.find((d) => d.platform === "tiktok")!;
    await ideas.scheduleDraft(
      owner.userId,
      owner.workspaceId,
      owner.projectId,
      tiktok.id,
      localDateTimeToUtc("2026-12-01T15:00", "Europe/Moscow"),
    );

    const from = new Date("2026-11-30T00:00:00.000Z");
    const to = new Date("2026-12-03T00:00:00.000Z");
    const filtered = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      timezone: "Europe/Moscow",
      platform: "tiktok",
    });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]?.kind).toBe("platform_draft");
    expect(filtered[0]?.platforms).toEqual(["tiktok"]);
  });

  it("returns scoped unique mediaIds for scheduled drafts and keeps empty lists", async () => {
    const owner = await registerOwner("draft-media");
    const otherProject = await projects.create(owner.userId, owner.workspaceId, { name: "Чужой проект медиа" });
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Медиа календарь",
      brief: "вложения",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;
    const telegram = idea.drafts.find((d) => d.platform === "telegram")!;
    const when = localDateTimeToUtc("2026-12-10T12:00", "Europe/Moscow");
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, vk.id, when);
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, telegram.id, when);

    const vkMedia = await prisma.mediaAsset.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: owner.projectId,
        uploadedById: owner.userId,
        originalName: "vk.png",
        mimeType: "image/png",
        sizeBytes: 12,
        storageKey: `cal-vk-${vk.id}`,
        storageDriver: "local",
      },
    });
    const tgMedia = await prisma.mediaAsset.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: owner.projectId,
        uploadedById: owner.userId,
        originalName: "tg.png",
        mimeType: "image/png",
        sizeBytes: 12,
        storageKey: `cal-tg-${telegram.id}`,
        storageDriver: "local",
      },
    });
    const foreignMedia = await prisma.mediaAsset.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: otherProject.id,
        uploadedById: owner.userId,
        originalName: "foreign.png",
        mimeType: "image/png",
        sizeBytes: 12,
        storageKey: `cal-foreign-${vk.id}`,
        storageDriver: "local",
      },
    });

    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, [vkMedia.id]);
    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, telegram.id, [tgMedia.id]);
    await prisma.platformDraftMedia.create({
      data: { draftId: vk.id, mediaId: foreignMedia.id, sortOrder: 9, role: "attachment" },
    });

    const from = new Date("2026-12-09T00:00:00.000Z");
    const to = new Date("2026-12-11T00:00:00.000Z");
    const listed = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
    });
    const vkEvent = listed.find((event) => event.kind === "platform_draft" && event.platforms[0] === "vk");
    const tgEvent = listed.find((event) => event.kind === "platform_draft" && event.platforms[0] === "telegram");
    expect(vkEvent?.mediaIds).toEqual([vkMedia.id]);
    expect(tgEvent?.mediaIds).toEqual([tgMedia.id]);
    expect(vkEvent?.mediaIds).not.toContain(foreignMedia.id);
    expect(vkEvent?.mediaIds).not.toContain(tgMedia.id);

    const tiktok = idea.drafts.find((d) => d.platform === "tiktok")!;
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, tiktok.id, when);
    const empty = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
      platform: "tiktok",
    });
    expect(empty).toHaveLength(1);
    expect(empty[0]?.mediaIds).toEqual([]);

    const vkOnly = await calendar.list(owner.userId, owner.workspaceId, {
      from,
      to,
      projectId: owner.projectId,
      timezone: "Europe/Moscow",
      platform: "vk",
    });
    expect(vkOnly).toHaveLength(1);
    expect(vkOnly[0]?.mediaIds).toEqual([vkMedia.id]);
  });
});