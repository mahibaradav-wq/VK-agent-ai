import { afterAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const ideas = createContentIdeaService(prisma);

function email(label: string) {
  return `mps.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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

describe("multi-platform studio", () => {
  it("creates five independent drafts from one idea", async () => {
    const owner = await registerOwner("five");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Запуск линейки",
      brief: "Короткий бриф для всех площадок.",
    });
    expect(idea.drafts).toHaveLength(5);
    const platforms = idea.drafts.map((d) => d.platform).sort();
    expect(platforms).toEqual(["instagram", "telegram", "tiktok", "vk", "zen"]);
    const bodies = new Set(idea.drafts.map((d) => ideas.getCurrentVersion(d)?.body));
    expect(bodies.size).toBeGreaterThanOrEqual(4);
  });

  it("isolates idea access across workspaces", async () => {
    const a = await registerOwner("ws-a");
    const b = await registerOwner("ws-b");
    const idea = await ideas.createIdea(a.userId, a.workspaceId, a.projectId, {
      title: "Секрет",
      brief: "Только проект A",
    });
    await expectAccess(
      ideas.getIdea(b.userId, b.workspaceId, b.projectId, idea.id),
      403,
    );
  });

  it("does not change other platform drafts when VK draft is edited", async () => {
    const owner = await registerOwner("vk-edit");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Изоляция версий",
      brief: "Общий бриф",
    });
    const loaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const vk = loaded.drafts.find((d) => d.platform === "vk")!;
    const telegramBefore = loaded.drafts.find((d) => d.platform === "telegram")!;
    const tgBodyBefore = ideas.getCurrentVersion(telegramBefore)?.body;

    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
      title: "VK только",
      body: "Уникальный текст VK " + Date.now(),
    });

    const reloaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const telegramAfter = reloaded.drafts.find((d) => d.platform === "telegram")!;
    expect(ideas.getCurrentVersion(telegramAfter)?.body).toBe(tgBodyBefore);
  });

  it("enqueues draft publish jobs without live social calls", async () => {
    const owner = await registerOwner("queue");
    const publish = createPlatformDraftPublishService(prisma, createDefaultDraftAdapters());
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Очередь",
      brief: "Тест mock",
    });
    const zen = idea.drafts.find((d) => d.platform === "zen")!;
    const job = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, zen.id);
    const processed = await publish.processJob(job.id);
    expect(processed?.status).toBe("completed");
    expect(processed?.externalId).toMatch(/^manual-export:zen:/);
    const draft = await prisma.platformDraft.findUniqueOrThrow({ where: { id: zen.id } });
    expect(draft.status).toBe("requires_manual_publishing");
  });

  it("blocks duplicate enqueue for the same version", async () => {
    const owner = await registerOwner("dup");
    const publish = createPlatformDraftPublishService(prisma, createDefaultDraftAdapters());
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Дубликат",
      brief: "Idempotency",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;
    const job = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    await publish.processJob(job.id);
    await expectAccess(
      publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id),
      409,
    );
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});