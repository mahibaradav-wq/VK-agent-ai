import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createMediaService } from "@/modules/media/media-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import { createUnconfiguredStorage } from "@/server/storage/s3-storage";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function email(label: string) {
  return `${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function expectAccess(promise: Promise<unknown>, status: 400 | 403 | 404, message: RegExp) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status, message: expect.stringMatching(message) });
}

async function registerOwner(label: string) {
  const address = email(label);
  const result = await auth.register(address, "password123");
  expect(result.ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]?.workspaceId ?? "";
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { address, userId: user.id, workspaceId, projectId: project.id };
}

describe("post editor and media library", () => {
  let storageDir = "";

  beforeAll(async () => {
    await prisma.$connect();
    storageDir = await mkdtemp(path.join(os.tmpdir(), "polka-media-"));
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("saves a draft, versions content, and invalidates approval", async () => {
    const owner = await registerOwner("post-draft");
    const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Первый заголовок");
    const first = await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
      title: "Кухня весной",
      body: "Текст для VK",
      platforms: ["vk"],
      mediaIds: [],
    });

    expect(first.changed).toBe(true);
    expect(first.version.number).toBe(2);
    expect(first.post.status).toBe("draft");
    expect(first.post.targets.map((target) => target.platform)).toEqual(["vk"]);

    await expectAccess(
      posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
        title: "Кухня весной",
        body: "Текст для VK",
        platforms: [],
        mediaIds: [],
      }),
      400,
      /хотя бы одну сеть/,
    );

    await prisma.post.update({ where: { id: created.id }, data: { status: "approved" } });
    await prisma.postTarget.updateMany({ where: { postId: created.id }, data: { status: "approved" } });

    const second = await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
      title: "Кухня весной",
      body: "Новый текст",
      platforms: ["vk", "telegram"],
      mediaIds: [],
    });

    expect(second.changed).toBe(true);
    expect(second.version.number).toBe(3);
    expect(second.post.status).toBe("draft");
    expect(second.post.targets.every((target) => target.status === "draft")).toBe(true);
    expect(second.post.versions.filter((version) => version.supersededAt).length).toBe(2);

    const withVariants = await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
      title: "ТГ заголовок",
      body: "Текст для канала",
      platforms: ["vk", "telegram"],
      variants: {
        telegram: { title: "ТГ заголовок", body: "Текст для канала" },
        vk: { title: "ВК заголовок", body: "Текст для стены" },
      },
      mediaIds: [],
    });
    expect(withVariants.version.variantsJson).toMatch(/Текст для стены/);
  });

  it("keeps an unscheduled draft as the Studio card until it is discarded or scheduled", async () => {
    const owner = await registerOwner("studio-card");
    const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Карусель без слотов");
    expect(await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId)).toHaveLength(1);

    await prisma.schedule.create({
      data: {
        postId: created.id,
        workspaceId: owner.workspaceId,
        startsAt: new Date("2026-12-01T09:00:00.000Z"),
        timezone: "Europe/Moscow",
      },
    });
    await prisma.post.update({ where: { id: created.id }, data: { status: "scheduled" } });
    expect(await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId)).toHaveLength(0);

    const leftover = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Недоделанный");
    await posts.discardStudioCard(owner.userId, owner.workspaceId, leftover.id);
    expect(await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId)).toHaveLength(0);
    expect((await prisma.post.findUniqueOrThrow({ where: { id: leftover.id } })).status).toBe("cancelled");
  });

  it("keeps a queued unpublished post as the Studio card until it hits the wall", async () => {
    const owner = await registerOwner("studio-queued");
    const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Ещё не на стене");
    await prisma.post.update({ where: { id: created.id }, data: { status: "queued" } });

    const cards = await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.id).toBe(created.id);
    expect(cards[0]?.status).toBe("queued");
    expect((await posts.collapseStudioPile(owner.userId, owner.workspaceId, owner.projectId)).cleared).toBe(0);

    await posts.discardStudioCard(owner.userId, owner.workspaceId, created.id);
    expect(await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId)).toHaveLength(0);
    expect((await prisma.post.findUniqueOrThrow({ where: { id: created.id } })).status).toBe("cancelled");
  });

  it("clears extra leftover Studio drafts and keeps the newest card", async () => {
    const owner = await registerOwner("studio-pile");
    await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Старый 1");
    await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Старый 2");
    await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Старый 3");
    expect((await posts.collapseStudioPile(owner.userId, owner.workspaceId, owner.projectId)).cleared).toBe(2);
    const kept = await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId);
    expect(kept).toHaveLength(1);
    expect(posts.currentVersion(kept[0]!)?.title).toBe("Старый 3");

    const current = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Текущая");
    await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Ещё одна");
    await posts.clearUnscheduledStudioCards(owner.userId, owner.workspaceId, owner.projectId, current.id);
    const remaining = await posts.listStudioCards(owner.userId, owner.workspaceId, owner.projectId);
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.id).toBe(current.id);
  });

  it("uploads a valid image and rejects a spoofed mediaId", async () => {
    const ownerA = await registerOwner("media-a");
    const ownerB = await registerOwner("media-b");
    const media = createMediaService(prisma, createLocalStorage(storageDir));
    const asset = await media.upload(ownerA.userId, ownerA.workspaceId, ownerA.projectId, {
      filename: "cover.png",
      declaredType: "image/png",
      bytes: png,
    });

    const postB = await posts.create(ownerB.userId, ownerB.workspaceId, ownerB.projectId);
    await expectAccess(media.get(ownerB.userId, ownerB.workspaceId, ownerB.projectId, asset.id), 403, /другому рабочему пространству/);
    await expectAccess(media.get(ownerB.userId, ownerA.workspaceId, ownerA.projectId, asset.id), 404, /не найдено/);
    const projectB = await projects.create(ownerA.userId, ownerA.workspaceId, { name: "Второй проект" });
    await expectAccess(media.get(ownerA.userId, ownerA.workspaceId, projectB.id, asset.id), 403, /другому проекту/);
    await expectAccess(
      posts.saveDraft(ownerB.userId, ownerB.workspaceId, postB.id, {
        title: "Чужой файл",
        body: "Нет",
        platforms: ["vk"],
        mediaIds: [asset.id],
      }),
      403,
      /другому рабочему пространству/,
    );
    await expectAccess(
      posts.get(ownerB.userId, ownerB.workspaceId, (await posts.create(ownerA.userId, ownerA.workspaceId, ownerA.projectId)).id),
      403,
      /другому рабочему пространству/,
    );
  });

  it("does not fake an S3 upload when the integration is not configured", async () => {
    const owner = await registerOwner("s3-missing");
    const media = createMediaService(prisma, createUnconfiguredStorage("S3"));
    await expectAccess(
      media.upload(owner.userId, owner.workspaceId, owner.projectId, {
        filename: "cover.png",
        declaredType: "image/png",
        bytes: png,
      }),
      400,
      /требуется настройка интеграции/,
    );
  });

  it("does not clear scheduled or queued cards during Studio cleanup", async () => {
    const owner = await registerOwner("studio-race-safe");
    const scheduled = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Scheduled race");
    await prisma.post.update({ where: { id: scheduled.id }, data: { status: "scheduled" } });

    const queued = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Queued race");
    await prisma.post.update({ where: { id: queued.id }, data: { status: "queued" } });

    const cleared = await posts.clearUnscheduledStudioCards(owner.userId, owner.workspaceId, owner.projectId);
    expect(cleared).toBe(0);
    expect((await prisma.post.findUniqueOrThrow({ where: { id: scheduled.id } })).status).toBe("scheduled");
    expect((await prisma.post.findUniqueOrThrow({ where: { id: queued.id } })).status).toBe("queued");
  });
});
