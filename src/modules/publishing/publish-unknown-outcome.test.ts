import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createPublishService } from "@/modules/publishing/publish-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);

function email(label: string) {
  return `unknown.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function registerOwner(label: string) {
  const address = email(label);
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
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

async function draft(owner: { userId: string; workspaceId: string; projectId: string }, platforms: string[]) {
  const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Пост");
  await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
    title: "Заголовок",
    body: "Текст публикации",
    platforms,
    mediaIds: [],
  });
  return created;
}

async function approve(owner: { userId: string; workspaceId: string }, postId: string) {
  await collab.submitForApproval(owner.userId, owner.workspaceId, postId);
  await collab.approve(owner.userId, owner.workspaceId, postId, "Ок");
}

describe("publish unknown outcome integrity (P1)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("Telegram: accepted then response lost maps to unknown and blocks enqueue retry", async () => {
    const owner = await registerOwner("tg-lost");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "unknown", code: "network_unknown", message: "Ответ потерян" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w1");
    expect(telegram.calls).toBe(1);
    await expect(
      publishing.enqueue(owner.userId, owner.workspaceId, post.id).then(
        () => {
          throw new Error("expected AccessError");
        },
        (error) => {
          expect(error).toBeInstanceOf(AccessError);
          expect(error).toMatchObject({ status: 400 });
        },
      ),
    ).resolves.toBeUndefined();
    expect(telegram.calls).toBe(1);
  });

  it("VK: wall.post unknown blocks a second publishNow", async () => {
    const owner = await registerOwner("vk-lost");
    const post = await draft(owner, ["vk"]);
    const vk = scripted("vk", [{ kind: "unknown", code: "network_unknown", message: "Ответ потерян" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    await publishing.publishNow(owner.userId, owner.workspaceId, post.id);
    expect(vk.calls).toBe(1);
    await expect(
      publishing.publishNow(owner.userId, owner.workspaceId, post.id).then(
        () => {
          throw new Error("expected AccessError");
        },
        (error) => {
          expect(error).toBeInstanceOf(AccessError);
          expect(error).toMatchObject({ status: 409 });
        },
      ),
    ).resolves.toBeUndefined();
    expect(vk.calls).toBe(1);
  });

  it("confirmManualVk does not call adapters again for vk_manual_photo", async () => {
    const owner = await registerOwner("vk-confirm");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "vk_manual_photo", message: "Скачайте JPEG и выложите пост во ВКонтакте вручную." },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w-vk-manual");
    expect(vk.calls).toBe(1);
    const confirmed = await publishing.confirmManualVk(owner.userId, owner.workspaceId, post.id);
    expect(confirmed.targets[0]?.status).toBe("published");
    expect(vk.calls).toBe(1);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
  });
});