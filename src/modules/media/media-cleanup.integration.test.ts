import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { enqueueMediaCleanup, processMediaCleanup } from "@/modules/media/media-cleanup";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { StorageDriver } from "@/server/storage/types";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);
const posts = createPostService(prisma);

async function setup(label: string) {
  const address = `media-race.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Гонка ${label}` });
  const root = await mkdtemp(path.join(os.tmpdir(), "polka-media-race-"));
  const storage: StorageDriver = createLocalStorage(root);
  const key = `${workspaceId}/${Math.random().toString(16).slice(2)}`;
  await storage.put(key, Buffer.from("bytes"), "image/png");
  const asset = await prisma.mediaAsset.create({
    data: {
      workspaceId,
      projectId: project.id,
      uploadedById: user.id,
      originalName: "a.png",
      mimeType: "image/png",
      sizeBytes: 5,
      storageKey: key,
      storageDriver: storage.driver,
    },
  });
  const post = await posts.create(user.id, workspaceId, project.id, "Гонка");
  const job = await enqueueMediaCleanup(prisma, {
    workspaceId,
    mediaAssetId: asset.id,
    storageKey: key,
    storageDriver: storage.driver,
  });
  const exists = () => access(path.join(root, key)).then(() => true, () => false);
  return { userId: user.id, workspaceId, asset, post, job, storage, exists };
}

const draft = (mediaIds: string[]) => ({ title: "Гонка", body: "Текст", platforms: ["telegram"], mediaIds });

describe("media cleanup vs. attaching media to a post (PostgreSQL)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("cancels cleanup when an attach holding the asset lock commits first", async () => {
    const ctx = await setup("attach-first");
    let cleanup: ReturnType<typeof processMediaCleanup> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "MediaAsset" WHERE "id" = ${ctx.asset.id} FOR UPDATE`;
      cleanup = processMediaCleanup(prisma, ctx.storage, ctx.job.id, "worker");
      await new Promise((resolve) => setTimeout(resolve, 300));
      await tx.postMedia.create({ data: { postId: ctx.post.id, mediaId: ctx.asset.id } });
    });

    await expect(cleanup!).resolves.toEqual({ state: "cancelled", reason: "media_in_use" });
    expect(await ctx.exists()).toBe(true);
    expect(await prisma.mediaAsset.findUnique({ where: { id: ctx.asset.id } })).not.toBeNull();
    expect(await prisma.mediaCleanupJob.findUniqueOrThrow({ where: { id: ctx.job.id } })).toMatchObject({
      status: "cancelled",
      storageDeleted: false,
    });
  });

  it("rejects an attach that arrives after cleanup committed, before the object is deleted", async () => {
    const ctx = await setup("cleanup-first");
    const base = ctx.storage.delete!;
    let attach: Promise<unknown> | undefined;
    ctx.storage.delete = vi.fn(async (key: string) => {
      attach = posts.saveDraft(ctx.userId, ctx.workspaceId, ctx.post.id, draft([ctx.asset.id]));
      await attach.catch(() => undefined);
      await base(key);
    });

    await expect(processMediaCleanup(prisma, ctx.storage, ctx.job.id)).resolves.toEqual({ state: "completed" });
    await expect(attach!).rejects.toMatchObject({ status: 404 });
    expect(await ctx.exists()).toBe(false);
    expect(await prisma.postMedia.count({ where: { postId: ctx.post.id } })).toBe(0);
  });

  it("never ends with a post pointing at a deleted file under real concurrency", async () => {
    for (let round = 0; round < 5; round += 1) {
      const ctx = await setup(`race-${round}`);
      const [cleanup, attach] = await Promise.allSettled([
        processMediaCleanup(prisma, ctx.storage, ctx.job.id),
        posts.saveDraft(ctx.userId, ctx.workspaceId, ctx.post.id, draft([ctx.asset.id])),
      ]);
      expect(cleanup.status).toBe("fulfilled");
      const state = cleanup.status === "fulfilled" ? cleanup.value.state : "rejected";
      const attached = await prisma.postMedia.count({ where: { postId: ctx.post.id } });

      if (state === "cancelled") {
        expect(attach.status).toBe("fulfilled");
        expect(attached).toBe(1);
        expect(await ctx.exists()).toBe(true);
      } else {
        expect(state).toBe("completed");
        expect(attach.status).toBe("rejected");
        expect(attached).toBe(0);
        expect(await ctx.exists()).toBe(false);
      }
    }
  });
});
