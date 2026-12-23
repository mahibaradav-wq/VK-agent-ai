import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createMediaService } from "@/modules/media/media-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import { storage as defaultStorage } from "@/server/storage";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const ideas = createContentIdeaService(prisma);

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function email(label: string) {
  return `studio-media.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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

async function localMediaService() {
  const root = await mkdtemp(path.join(os.tmpdir(), "studio-media-"));
  const driver = createLocalStorage(root);
  return {
    media: createMediaService(prisma, driver),
    root,
    exists: (key: string) => access(path.join(root, key)).then(() => true, () => false),
  };
}

async function expectAccess(promise: Promise<unknown>, status: 403 | 404 | 409) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status });
}

describe("studio platform draft media isolation", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("uploads a real PNG, attaches to draft, serves via readFile, and detaches", async () => {
    const owner = await registerOwner("upload-attach");
    const { media } = await localMediaService();
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Медиа",
      brief: "тест файла",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;

    const asset = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "pixel.png",
      declaredType: "image/png",
      bytes: png,
    });
    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, [asset.id]);

    const file = await media.readFile(owner.userId, owner.workspaceId, owner.projectId, asset.id);
    expect(file.media.mimeType).toBe("image/png");
    expect(file.bytes.byteLength).toBeGreaterThan(0);

    const readable = await media.assertReadable(owner.userId, owner.workspaceId, owner.projectId, asset.id);
    expect(readable.id).toBe(asset.id);

    await ideas.detachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, asset.id);
    const links = await prisma.platformDraftMedia.count({ where: { draftId: vk.id } });
    expect(links).toBe(0);
  });

  it("rejects foreign workspace and foreign project media on attach", async () => {
    const a = await registerOwner("proj-a");
    const b = await registerOwner("proj-b");
    const projectB2 = await projects.create(b.userId, b.workspaceId, { name: "Второй проект B" });
    const { media } = await localMediaService();

    const ideaA = await ideas.createIdea(a.userId, a.workspaceId, a.projectId, {
      title: "A",
      brief: "изоляция",
    });
    const draftA = ideaA.drafts[0]!;

    const assetA = await media.upload(a.userId, a.workspaceId, a.projectId, {
      filename: "a.png",
      declaredType: "image/png",
      bytes: png,
    });
    const assetB = await media.upload(b.userId, b.workspaceId, b.projectId, {
      filename: "b.png",
      declaredType: "image/png",
      bytes: png,
    });
    const assetB2 = await media.upload(b.userId, b.workspaceId, projectB2.id, {
      filename: "b2.png",
      declaredType: "image/png",
      bytes: png,
    });

    await expectAccess(
      ideas.attachMedia(a.userId, a.workspaceId, a.projectId, draftA.id, [assetB.id]),
      404,
    );
    await expectAccess(
      ideas.attachMedia(b.userId, b.workspaceId, b.projectId, draftA.id, [assetA.id]),
      403,
    );
    await expectAccess(
      ideas.attachMedia(b.userId, b.workspaceId, b.projectId, draftA.id, [assetB2.id]),
      403,
    );
    const ideaB = await ideas.createIdea(b.userId, b.workspaceId, b.projectId, { title: "B", brief: "x" });
    await expectAccess(
      ideas.attachMedia(b.userId, b.workspaceId, b.projectId, ideaB.drafts[0]!.id, [assetB2.id]),
      403,
    );
  });

  it("rejects detach of media not linked to the draft", async () => {
    const owner = await registerOwner("detach-guard");
    const other = await registerOwner("detach-other");
    const { media } = await localMediaService();
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Detach",
      brief: "guard",
    });
    const draft = idea.drafts.find((d) => d.platform === "telegram")!;
    const asset = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "only.png",
      declaredType: "image/png",
      bytes: png,
    });

    await expectAccess(
      ideas.detachMedia(owner.userId, owner.workspaceId, owner.projectId, draft.id, asset.id),
      404,
    );

    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, draft.id, [asset.id]);
    const ideaOther = await ideas.createIdea(other.userId, other.workspaceId, other.projectId, {
      title: "Чужой",
      brief: "x",
    });
    await expectAccess(
      ideas.detachMedia(other.userId, other.workspaceId, other.projectId, ideaOther.drafts[0]!.id, asset.id),
      404,
    );
  });

  it("allows re-upload and re-attach after detach", async () => {
    const owner = await registerOwner("reattach");
    const { media } = await localMediaService();
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Повтор",
      brief: "x",
    });
    const draft = idea.drafts.find((d) => d.platform === "zen")!;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const asset = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
        filename: `try-${attempt}.png`,
        declaredType: "image/png",
        bytes: png,
      });
      await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, draft.id, [asset.id]);
      expect(await prisma.platformDraftMedia.count({ where: { draftId: draft.id, mediaId: asset.id } })).toBe(1);
      await ideas.detachMedia(owner.userId, owner.workspaceId, owner.projectId, draft.id, asset.id);
    }
  });

  it("discards orphan upload when attach never succeeds", async () => {
    const owner = await registerOwner("orphan");
    const { media, exists } = await localMediaService();
    const asset = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "orphan.png",
      declaredType: "image/png",
      bytes: png,
    });
    expect(await exists(asset.storageKey)).toBe(true);
    await media.discardUnattached(owner.userId, owner.workspaceId, owner.projectId, asset.id);
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toBeNull();
    expect(await prisma.platformDraftMedia.count({ where: { mediaId: asset.id } })).toBe(0);
  });

  it("refuses to discard media that is already attached to a draft", async () => {
    const owner = await registerOwner("discard-attached");
    const { media } = await localMediaService();
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Вложение",
      brief: "нельзя удалить",
    });
    const draft = idea.drafts.find((item) => item.platform === "vk")!;
    const asset = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "attached.png",
      declaredType: "image/png",
      bytes: png,
    });
    await ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, draft.id, [asset.id]);
    await expectAccess(
      media.discardUnattached(owner.userId, owner.workspaceId, owner.projectId, asset.id),
      409,
    );
    expect(await prisma.mediaAsset.findUnique({ where: { id: asset.id } })).not.toBeNull();
  });

  it("blocks cross-workspace streaming via assertReadable", async () => {
    if (!defaultStorage.ready) {
      return;
    }
    const a = await registerOwner("stream-a");
    const b = await registerOwner("stream-b");
    const media = createMediaService(prisma, defaultStorage);
    const asset = await media.upload(a.userId, a.workspaceId, a.projectId, {
      filename: "stream.png",
      declaredType: "image/png",
      bytes: png,
    });
    await expectAccess(media.assertReadable(b.userId, b.workspaceId, b.projectId, asset.id), 403);
    await expectAccess(media.readFile(b.userId, b.workspaceId, b.projectId, asset.id), 403);
  });

  it("blocks cross-project streaming via assertReadable", async () => {
    const owner = await registerOwner("stream-proj");
    const projectB = await projects.create(owner.userId, owner.workspaceId, { name: "Проект B stream" });
    const { media } = await localMediaService();
    const assetB = await media.upload(owner.userId, owner.workspaceId, projectB.id, {
      filename: "b.png",
      declaredType: "image/png",
      bytes: png,
    });
    await expectAccess(media.assertReadable(owner.userId, owner.workspaceId, owner.projectId, assetB.id), 403);
    const readable = await media.assertReadable(owner.userId, owner.workspaceId, projectB.id, assetB.id);
    expect(readable.id).toBe(assetB.id);
  });
});