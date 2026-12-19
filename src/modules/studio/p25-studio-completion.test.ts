import { describe, expect, it } from "vitest";

import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createStudioAiService } from "@/modules/studio/studio-ai-service";
import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";
import type { AiGenerateOutput, AiProvider } from "@/server/ai/types";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const ideas = createContentIdeaService(prisma);

function email(label: string) {
  return `p25.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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

function mockAi(text: string): AiProvider {
  return {
    name: "mock",
    model: "mock",
    imageModel: "none",
    ready: true,
    imageReady: false,
    async generate() {
      return {
        title: "Mock title",
        body: text,
        items: [],
        raw: text,
        provider: "mock",
        model: "mock",
      } satisfies AiGenerateOutput;
    },
    async generateImage() {
      throw new Error("no image");
    },
  };
}

describe("P2.5 studio completion", () => {
  it("restores version without touching other platform drafts", async () => {
    const owner = await registerOwner("restore");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Версии",
      brief: "тест",
    });
    const loaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const vk = loaded.drafts.find((d) => d.platform === "vk")!;
    const tgBefore = ideas.getCurrentVersion(loaded.drafts.find((d) => d.platform === "telegram")!)?.body;

    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
      title: "Новый",
      body: "Текст v2",
    });
    const versions = await ideas.listVersions(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    expect(versions.length).toBeGreaterThanOrEqual(2);
    const first = versions.find((v) => v.number === 1)!;
    await ideas.restoreVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, first.number);

    const reloaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const vkBody = ideas.getCurrentVersion(reloaded.drafts.find((d) => d.platform === "vk")!)?.body;
    expect(vkBody).toBe(first.body);
    const tgAfter = ideas.getCurrentVersion(reloaded.drafts.find((d) => d.platform === "telegram")!)?.body;
    expect(tgAfter).toBe(tgBefore);
  });

  it("schedules draft for calendar", async () => {
    const owner = await registerOwner("schedule");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Календарь",
      brief: "слот",
    });
    const zen = idea.drafts.find((d) => d.platform === "zen")!;
    const when = new Date(Date.now() + 86_400_000);
    await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, zen.id, when);
    const row = await prisma.platformDraft.findUniqueOrThrow({ where: { id: zen.id } });
    expect(row.status).toBe("scheduled");
    expect(row.scheduledAt).toBeTruthy();
  });

  it("uses mock AI provider with distinct promptKind", async () => {
    const owner = await registerOwner("mock-ai");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "AI",
      brief: "бриф",
    });
    const ig = idea.drafts.find((d) => d.platform === "instagram")!;
    const provider = mockAi("Уникальный mock текст для Instagram");
    const result = await createStudioAiService(prisma, provider).generateForPlatform(
      owner.userId,
      owner.workspaceId,
      "instagram",
      { title: idea.title, brief: idea.brief },
    );
    expect(result.provider).toBe("mock");
    expect(result.body).toContain("mock");
    await ideas.generateDraftContent(owner.userId, owner.workspaceId, owner.projectId, ig.id, provider);
    const versions = await ideas.listVersions(owner.userId, owner.workspaceId, owner.projectId, ig.id);
    expect(versions[0]?.promptKind).toMatch(/^studio:instagram:/);
  });
});