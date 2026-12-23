import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createAiService } from "@/modules/ai/ai-service";
import { createMediaService } from "@/modules/media/media-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createPublishService } from "@/modules/publishing/publish-service";
import { WATCH_IDEAS_KIND, createWatchService } from "@/modules/watch/watch-service";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";
import type { AiGenerateOutput, AiImageOutput, AiProvider } from "@/server/ai/types";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { VkApiResult, VkTransport } from "@/server/social/vk-api";

const VK_TOKEN = `vk1.a.${"A".repeat(80)}`;
const auditPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function scriptedVk(
  handlers: Record<string, VkApiResult<unknown> | ((params: Record<string, string | number>) => VkApiResult<unknown>)>,
): VkTransport & { methods: string[] } {
  const methods: string[] = [];
  return {
    methods,
    async call(_token, method, params = {}) {
      methods.push(method);
      const handler = handlers[method];
      if (!handler) {
        return { ok: false, error_code: 3, error_msg: `unexpected ${method}` };
      }
      return typeof handler === "function" ? handler(params) : handler;
    },
  };
}

function scriptedAi(output: AiGenerateOutput): AiProvider {
  return {
    name: "scripted",
    model: "test-model",
    imageModel: "none",
    ready: true,
    imageReady: false,
    async generate() {
      return output;
    },
    async generateImage() {
      return { bytes: auditPng, mimeType: "image/png", provider: "scripted", model: "test" } satisfies AiImageOutput;
    },
  };
}

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const posts = createPostService(prisma);
const collab = createCollaborationService(prisma);

function email(label: string) {
  return `p233.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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
  return { userId: user.id, workspaceId, projectId: project.id, email: address };
}

async function expectAccess(promise: Promise<unknown>, status: 403 | 404, message: RegExp) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status, message: expect.stringMatching(message) });
}

function scripted(platform: string, outcomes: PublishOutcome[]): SocialAdapter & { calls: number } {
  const adapter = {
    platform,
    calls: 0,
    async publish() {
      adapter.calls += 1;
      return outcomes[Math.min(adapter.calls - 1, outcomes.length - 1)]!;
    },
  };
  return adapter;
}

describe("PR81 integration — project/workspace isolation audit (P2.3.3)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("rejects cross-workspace publish enqueue and manual resend authorize without side effects", async () => {
    const ownerA = await registerOwner("iso-pub-a");
    const ownerB = await registerOwner("iso-pub-b");
    const postA = await posts.create(ownerA.userId, ownerA.workspaceId, ownerA.projectId, "Пост A");
    await posts.saveDraft(ownerA.userId, ownerA.workspaceId, postA.id, {
      title: "Заголовок A",
      body: "Текст",
      platforms: ["vk"],
      mediaIds: [],
    });
    await collab.submitForApproval(ownerA.userId, ownerA.workspaceId, postA.id);
    await collab.approve(ownerA.userId, ownerA.workspaceId, postA.id, "ok");
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("vk", [{ kind: "unknown", code: "network_unknown", message: "lost" }]),
      ]),
    });
    const jobA = await publishing.enqueue(ownerA.userId, ownerA.workspaceId, postA.id);
    await publishing.processJob(jobA.id, "p233-iso");
    const targetA = await prisma.postTarget.findFirstOrThrow({ where: { postId: postA.id, platform: "vk" } });
    const attemptA = await prisma.publishAttempt.findFirstOrThrow({
      where: { targetId: targetA.id, kind: "unknown" },
    });
    const auditBefore = await prisma.auditLog.count();

    await expectAccess(publishing.enqueue(ownerB.userId, ownerB.workspaceId, postA.id), 403, /другому рабочему пространству/);
    await expectAccess(
      publishing.authorizeManualResend(ownerB.userId, ownerB.workspaceId, {
        targetId: targetA.id,
        publishAttemptId: attemptA.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      403,
      /другому рабочему пространству/,
    );
    await expectAccess(
      publishing.authorizeManualResend(ownerA.userId, ownerB.workspaceId, {
        targetId: targetA.id,
        publishAttemptId: attemptA.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      404,
      /не найден/,
    );
    expect(await prisma.auditLog.count()).toBe(auditBefore);
    expect((await prisma.postTarget.findUniqueOrThrow({ where: { id: targetA.id } })).lastError ?? "").not.toMatch(
      /manual_resend/,
    );
  });

  it("rejects spoofed workspaceId for a foreign post on publishNow and getForPost", async () => {
    const ownerA = await registerOwner("spoof-a");
    const ownerB = await registerOwner("spoof-b");
    const postA = await posts.create(ownerA.userId, ownerA.workspaceId, ownerA.projectId, "Чужой пост");
    const publishing = createPublishService(prisma, { queue: createInlineQueue() });
    await expectAccess(publishing.getForPost(ownerB.userId, ownerB.workspaceId, postA.id), 403, /другому рабочему пространству/);
    await expectAccess(publishing.publishNow(ownerB.userId, ownerA.workspaceId, postA.id), 404, /не найден/);
  });

  it("rejects cross-project media attach on saveDraft", async () => {
    const owner = await registerOwner("media-xproj");
    const projectB = await projects.create(owner.userId, owner.workspaceId, { name: "Проект B" });
    const storageDir = await mkdtemp(path.join(os.tmpdir(), "p233-media-"));
    const storage = createLocalStorage(storageDir);
    const media = createMediaService(prisma, storage);
    const assetA = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "a.png",
      declaredType: "image/png",
      bytes: auditPng,
    });
    const postB = await posts.create(owner.userId, owner.workspaceId, projectB.id, "Пост B");
    await expectAccess(
      posts.saveDraft(owner.userId, owner.workspaceId, postB.id, {
        title: "Заголовок",
        body: "Текст",
        platforms: ["vk"],
        mediaIds: [assetA.id],
      }),
      403,
      /другому проекту/,
    );
  });

  it("blocks watch applyIdea when requestId belongs to another project", async () => {
    const owner = await registerOwner("watch-proj");
    const projectB = await projects.create(owner.userId, owner.workspaceId, { name: "Watch B" });
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 33, name: "Тест", type: "group" }] } },
      "wall.get": {
        ok: true,
        response: { count: 1, items: [{ id: 1, owner_id: -33, date: 1731600000, text: "Пост" }] },
      },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider: scriptedAi({
          title: "Идеи",
          body: "Тело",
          items: ["Идея 1 || почему || хук", "Идея 2 || почему || хук"],
          raw: "",
          provider: "scripted",
          model: "test",
        }),
      }),
    });
    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club33");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId });
    expect(collected.request.kind).toBe(WATCH_IDEAS_KIND);
    await expectAccess(
      watch.applyIdea(owner.userId, owner.workspaceId, collected.request.id, 0, projectB.id),
      403,
      /другому проекту/,
    );
    const row = await prisma.aIRequest.findUniqueOrThrow({ where: { id: collected.request.id } });
    expect(JSON.parse(row.itemsJson)).toHaveLength(2);
  });

  it("does not list publish jobs from another workspace", async () => {
    const ownerA = await registerOwner("jobs-a");
    const ownerB = await registerOwner("jobs-b");
    const postA = await posts.create(ownerA.userId, ownerA.workspaceId, ownerA.projectId, "Job A");
    await posts.saveDraft(ownerA.userId, ownerA.workspaceId, postA.id, {
      title: "Job test",
      body: "body",
      platforms: ["vk"],
      mediaIds: [],
    });
    await collab.submitForApproval(ownerA.userId, ownerA.workspaceId, postA.id);
    await collab.approve(ownerA.userId, ownerA.workspaceId, postA.id, "ok");
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "success", externalId: "1" }])]),
    });
    await publishing.enqueue(ownerA.userId, ownerA.workspaceId, postA.id);
    const listB = await publishing.list(ownerB.userId, ownerB.workspaceId);
    expect(listB).toHaveLength(0);
    const listA = await publishing.list(ownerA.userId, ownerA.workspaceId);
    expect(listA.length).toBeGreaterThan(0);
  });
});