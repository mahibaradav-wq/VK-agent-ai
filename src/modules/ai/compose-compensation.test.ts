import { access, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAiService } from "@/modules/ai/ai-service";
import { createAuthService } from "@/modules/auth/auth-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import type { AiGenerateOutput, AiProvider } from "@/server/ai/types";
import { withDbFault, type DbFault } from "@/server/db/db-fault.testing";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);
const posts = createPostService(prisma);

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const sample: AiGenerateOutput = {
  title: "Полки без хаоса",
  body: "Разбираем кладовку за вечер.",
  items: [],
  raw: "{}",
  provider: "scripted",
  model: "test-model",
};

const provider: AiProvider = {
  name: "scripted",
  model: "test-model",
  imageModel: "test-image",
  ready: true,
  imageReady: true,
  async generate() {
    return sample;
  },
  async generateImage() {
    return { bytes: png, mimeType: "image/png", provider: "scripted", model: "test-image" };
  },
};

async function setup(label: string) {
  const address = `compose-comp.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Студия ${label}` });
  const older = await posts.create(user.id, workspaceId, project.id, "Старая карточка");
  const newer = await posts.create(user.id, workspaceId, project.id, "Ещё карточка");
  const root = await mkdtemp(path.join(os.tmpdir(), "polka-compose-comp-"));
  const storage = createLocalStorage(root);
  const exists = (key: string) => access(path.join(root, key)).then(() => true, () => false);
  return { userId: user.id, workspaceId, projectId: project.id, studioCards: [older.id, newer.id], storage, exists };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

function service(ctx: Ctx, fault?: DbFault) {
  return createAiService(fault ? withDbFault(prisma, fault) : prisma, {
    provider,
    storage: ctx.storage,
    monthlyLimit: 10,
  });
}

function compose(ctx: Ctx, fault?: DbFault) {
  return service(ctx, fault).composeAgentPost(ctx.userId, ctx.workspaceId, {
    prompt: "полки",
    platform: "telegram",
    projectId: ctx.projectId,
  });
}

async function studioStatuses(ctx: Ctx) {
  const rows = await prisma.post.findMany({ where: { id: { in: ctx.studioCards } }, select: { status: true } });
  return rows.map((row) => row.status);
}

async function expectNothingLeftBehind(ctx: Ctx) {
  expect(await prisma.post.count({ where: { workspaceId: ctx.workspaceId } })).toBe(2);
  expect(await prisma.aIRequest.count({ where: { workspaceId: ctx.workspaceId } })).toBe(0);
  expect(await prisma.mediaAsset.count({ where: { workspaceId: ctx.workspaceId } })).toBe(0);
  const jobs = await prisma.mediaCleanupJob.findMany({ where: { workspaceId: ctx.workspaceId, mediaAssetId: { not: null } } });
  expect(jobs.length).toBeGreaterThan(0);
  for (const job of jobs) {
    expect(job).toMatchObject({ status: "completed", storageDeleted: true });
    expect(await ctx.exists(job.storageKey)).toBe(false);
  }
}

describe("Agent compose compensation", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("replaces existing Studio cards only after the whole compose succeeded", async () => {
    const ctx = await setup("ok");
    const composed = await compose(ctx);
    expect(await studioStatuses(ctx)).toEqual(["cancelled", "cancelled"]);
    expect(composed.post.status).toBe("draft");
    expect((await service(ctx).usage(ctx.userId, ctx.workspaceId)).used).toBe(2);
  });

  it("keeps Studio cards and removes the new post, request and media when a later write fails", async () => {
    const ctx = await setup("ai-request-fails");
    await expect(compose(ctx, { model: "aIRequest", method: "create", inTransaction: false })).rejects.toThrow(
      "injected_aIRequest_create",
    );

    expect(await studioStatuses(ctx)).toEqual(["draft", "draft"]);
    await expectNothingLeftBehind(ctx);
    expect((await service(ctx).usage(ctx.userId, ctx.workspaceId)).used).toBe(2);
  });

  it("rolls the Studio clear back atomically when clearing itself fails", async () => {
    const ctx = await setup("clear-fails");
    await expect(
      compose(ctx, {
        model: "auditLog",
        method: "create",
        inTransaction: true,
        when: (args) => args.data?.action === "CLEAR_STUDIO_CARDS",
      }),
    ).rejects.toThrow("injected_auditLog_create");

    expect(await studioStatuses(ctx)).toEqual(["draft", "draft"]);
    await expectNothingLeftBehind(ctx);
    expect(await prisma.auditLog.count({ where: { action: "COMPOSE_AGENT_POST", actorId: ctx.userId } })).toBe(0);
    expect((await service(ctx).usage(ctx.userId, ctx.workspaceId)).used).toBe(2);
  });

  it("does not write COMPOSE_AGENT_POST when the final audit insert fails", async () => {
    const ctx = await setup("compose-audit-fails");
    await expect(
      compose(ctx, {
        model: "auditLog",
        method: "create",
        inTransaction: false,
        when: (args) => args.data?.action === "COMPOSE_AGENT_POST",
      }),
    ).rejects.toThrow("injected_auditLog_create");

    expect(await prisma.auditLog.count({ where: { action: "COMPOSE_AGENT_POST", actorId: ctx.userId } })).toBe(0);
    expect(await studioStatuses(ctx)).toEqual(["cancelled", "cancelled"]);
    // Compensation must tear down the draft post and uploaded media even though studio clear already ran.
    expect(await prisma.post.count({ where: { workspaceId: ctx.workspaceId } })).toBe(2);
    expect(await prisma.mediaAsset.count({ where: { workspaceId: ctx.workspaceId } })).toBe(0);
    expect(await prisma.aIRequest.count({ where: { workspaceId: ctx.workspaceId } })).toBe(0);
  });

  it("records a compensation failure without masking the original error or deleting the file", async () => {
    const ctx = await setup("enqueue-fails");
    const db = withDbFault(withDbFault(prisma, { model: "aIRequest", method: "create", inTransaction: false }), {
      model: "mediaCleanupJob",
      method: "create",
      inTransaction: false,
      when: (args) => args.data?.status === "pending",
    });
    const ai = createAiService(db, { provider, storage: ctx.storage, monthlyLimit: 10 });

    await expect(
      ai.composeAgentPost(ctx.userId, ctx.workspaceId, { prompt: "полки", platform: "telegram", projectId: ctx.projectId }),
    ).rejects.toThrow("injected_aIRequest_create");

    const [asset] = await prisma.mediaAsset.findMany({ where: { workspaceId: ctx.workspaceId } });
    expect(asset).toBeDefined();
    expect(await ctx.exists(asset!.storageKey)).toBe(true);
    expect(
      await prisma.auditLog.count({ where: { action: "COMPOSE_COMPENSATION_FAILED", entityId: asset!.id } }),
    ).toBe(1);
    expect(await studioStatuses(ctx)).toEqual(["draft", "draft"]);
    expect((await ai.usage(ctx.userId, ctx.workspaceId)).used).toBe(2);
  });

  it("cleans up media detached from a card after a visual revise", async () => {
    const ctx = await setup("revise-detach");
    const composed = await compose(ctx);

    await service(ctx).reviseStudioCard(ctx.userId, ctx.workspaceId, {
      postId: composed.post.id,
      comment: "новая картинка",
      rewrite: "visual",
    });

    expect(await prisma.mediaAsset.findUnique({ where: { id: composed.mediaId } })).toBeNull();
    const card = await posts.get(ctx.userId, ctx.workspaceId, composed.post.id);
    expect(card.media).toHaveLength(1);
    expect(card.media[0]!.mediaId).not.toBe(composed.mediaId);
  });

  it("rolls back the draft when a supplemental revise audit cannot be written", async () => {
    const ctx = await setup("revise-audit-fails");
    const revisingProvider: AiProvider = {
      ...provider,
      async generate() {
        return { ...sample, title: "Новый заголовок", body: "Новый текст revise." };
      },
    };
    const composed = await compose(ctx);
    const originalTitle = composed.post.versions.find((item) => !item.supersededAt)?.title ?? "";

    await expect(
      createAiService(
        withDbFault(prisma, {
          model: "auditLog",
          method: "create",
          inTransaction: true,
          when: (args) => args.data?.action === "REVISE_STUDIO_CARD",
        }),
        { provider: revisingProvider, storage: ctx.storage, monthlyLimit: 10 },
      ).reviseStudioCard(ctx.userId, ctx.workspaceId, {
        postId: composed.post.id,
        comment: "короче",
        rewrite: "text",
      }),
    ).rejects.toThrow("injected_auditLog_create");

    const card = await posts.get(ctx.userId, ctx.workspaceId, composed.post.id);
    const version = card.versions.find((item) => !item.supersededAt);
    expect(version?.title).toBe(originalTitle);
    expect(await prisma.auditLog.count({ where: { action: "REVISE_STUDIO_CARD", actorId: ctx.userId } })).toBe(0);
  });

  it("deletes new revise visuals but keeps the card's media when saving the revision fails", async () => {
    const ctx = await setup("revise-fails");
    const composed = await compose(ctx);
    const originalMediaId = composed.mediaId;

    await expect(
      service(ctx, { model: "postMedia", method: "createMany", inTransaction: true }).reviseStudioCard(
        ctx.userId,
        ctx.workspaceId,
        { postId: composed.post.id, comment: "другая картинка", rewrite: "visual" },
      ),
    ).rejects.toThrow("injected_postMedia_createMany");

    const card = await posts.get(ctx.userId, ctx.workspaceId, composed.post.id);
    expect(card.media.map((item) => item.mediaId)).toEqual([originalMediaId]);
    const remaining = await prisma.mediaAsset.findMany({ where: { workspaceId: ctx.workspaceId } });
    expect(remaining.map((asset) => asset.id)).toEqual([originalMediaId]);
    expect(await ctx.exists(remaining[0]!.storageKey)).toBe(true);
    const reviseJobs = await prisma.mediaCleanupJob.findMany({
      where: { workspaceId: ctx.workspaceId, mediaAssetId: { not: null } },
    });
    expect(reviseJobs).toHaveLength(1);
    expect(reviseJobs[0]).toMatchObject({ status: "completed", storageDeleted: true });
    expect(await ctx.exists(reviseJobs[0]!.storageKey)).toBe(false);
    // compose: text + image; revise: one more image is still charged for.
    expect((await service(ctx).usage(ctx.userId, ctx.workspaceId)).used).toBe(3);
  });
});
