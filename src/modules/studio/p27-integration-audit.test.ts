import { describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { prisma } from "@/server/db/prisma";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";
import type { DraftAdapterRegistry } from "@/server/social/draft-adapter-types";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const ideas = createContentIdeaService(prisma);

async function registerOwner(label: string) {
  const address = `p27.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address.trim().toLowerCase() },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

async function expectAccess(promise: Promise<unknown>, status: 400 | 403 | 404 | 409) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status });
}

describe("P2.7 integration audit regressions", () => {
  it("does not mark simulated VK queue success as published", async () => {
    const owner = await registerOwner("sim-vk");
    const publish = createPlatformDraftPublishService(prisma, createDefaultDraftAdapters());
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Симуляция VK",
      brief: "без живой публикации",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const job = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    const processed = await publish.processJob(job.id);
    expect(processed?.status).toBe("completed");
    expect(processed?.externalId).toMatch(/^simulated:vk:/);
    const draft = await prisma.platformDraft.findUniqueOrThrow({ where: { id: vk.id } });
    expect(draft.status).toBe("requires_manual_publishing");
  });

  it("retries a failed draft job with the same idempotency key", async () => {
    const owner = await registerOwner("retry");
    let attempts = 0;
    const adapters: DraftAdapterRegistry = {
      get(platform) {
        return {
          platform,
          integrationMode: "simulated",
          async publishDraft() {
            attempts += 1;
            if (attempts === 1) {
              return { kind: "permanent_failure", code: "boom", message: "first try" };
            }
            return { kind: "success", externalId: `simulated:${platform}:retry` };
          },
        };
      },
    };
    const publish = createPlatformDraftPublishService(prisma, adapters);
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Повтор",
      brief: "после ошибки",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const first = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    const failed = await publish.processJob(first.id);
    expect(failed?.status).toBe("failed");

    const retried = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    expect(retried.id).toBe(first.id);
    expect(retried.status).toBe("pending");
    const processed = await publish.processJob(retried.id);
    expect(processed?.status).toBe("completed");
    expect(await prisma.platformDraftPublishJob.count({ where: { draftId: vk.id } })).toBe(1);
  });

  it("parks an unknown draft outcome for manual check and blocks automatic retry", async () => {
    const owner = await registerOwner("unknown");
    const adapters: DraftAdapterRegistry = {
      get(platform) {
        return {
          platform,
          integrationMode: "simulated",
          async publishDraft() {
            return { kind: "unknown", code: "timeout", message: "площадка не ответила" };
          },
        };
      },
    };
    const publish = createPlatformDraftPublishService(prisma, adapters);
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Неизвестно",
      brief: "не ретраить",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const job = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    const processed = await publish.processJob(job.id);
    expect(processed?.status).toBe("requires_manual_check");
    await expectAccess(
      publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id),
      409,
    );
    const replay = await publish.processJob(job.id);
    expect(replay?.status).toBe("requires_manual_check");
  });

  it("claims a pending draft job once under concurrent processJob", async () => {
    const owner = await registerOwner("claim");
    let calls = 0;
    const adapters: DraftAdapterRegistry = {
      get(platform) {
        return {
          platform,
          integrationMode: "simulated",
          async publishDraft() {
            calls += 1;
            await new Promise((resolve) => setTimeout(resolve, 40));
            return { kind: "success", externalId: `simulated:${platform}:once` };
          },
        };
      },
    };
    const publish = createPlatformDraftPublishService(prisma, adapters);
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Гонка",
      brief: "один claim",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const job = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    await Promise.all([publish.processJob(job.id), publish.processJob(job.id)]);
    expect(calls).toBe(1);
    const stored = await prisma.platformDraftPublishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(stored.status).toBe("completed");
    expect(stored.attemptCount).toBe(1);
  });

  it("rejects binding a social account from another project", async () => {
    const owner = await registerOwner("bind");
    const projectB = await projects.create(owner.userId, owner.workspaceId, { name: "Проект B bind" });
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Привязка",
      brief: "изоляция аккаунта",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const foreign = await prisma.socialAccount.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: projectB.id,
        platform: "vk",
        displayName: "Чужой клуб",
        status: "connected",
      },
    });
    const unbound = await prisma.socialAccount.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: null,
        platform: "vk",
        displayName: "Глобальный клуб",
        status: "connected",
      },
    });
    const own = await prisma.socialAccount.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: owner.projectId,
        platform: "vk",
        displayName: "Свой клуб",
        status: "connected",
      },
    });

    await expectAccess(
      ideas.bindSocialAccount(owner.userId, owner.workspaceId, owner.projectId, vk.id, foreign.id),
      403,
    );
    await expectAccess(
      ideas.bindSocialAccount(owner.userId, owner.workspaceId, owner.projectId, vk.id, unbound.id),
      403,
    );
    const bound = await ideas.bindSocialAccount(
      owner.userId,
      owner.workspaceId,
      owner.projectId,
      vk.id,
      own.id,
    );
    expect(bound.socialAccountId).toBe(own.id);
  });

  it("returns every draft version for restore, not only the latest three", async () => {
    const owner = await registerOwner("versions");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Версии",
      brief: "больше трёх",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    for (let index = 0; index < 4; index += 1) {
      await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
        title: `VK ${index}`,
        body: `Текст ${index}`,
      });
    }
    const loaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const draft = loaded.drafts.find((item) => item.platform === "vk")!;
    expect(draft.versions.length).toBeGreaterThanOrEqual(5);
    expect(draft.versions.some((version) => version.number === 1)).toBe(true);
  });
});
