import { describe, expect, it, vi } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAiService } from "@/modules/ai/ai-service";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { promptKindFor, promptPackFor } from "@/modules/studio/studio-ai-prompts";
import { createStudioAiService } from "@/modules/studio/studio-ai-service";
import { studioPlatformOrder } from "@/modules/studio/platforms";
import { prisma } from "@/server/db/prisma";
import { assertPaidAiAllowed, isAiLiveEnabled } from "@/server/ai/live-guard";
import type { AiProvider } from "@/server/ai/types";
import { createUnconfiguredAiProvider } from "@/server/ai/unconfigured";

import { registerOwner } from "./helpers";

function mockProvider(generate: AiProvider["generate"]): AiProvider {
  return {
    name: "mock",
    model: "mock",
    imageModel: "none",
    ready: true,
    imageReady: false,
    generate,
    async generateImage() {
      throw new Error("image generation is not used in studio acceptance");
    },
  };
}

describe("P2.8 AI acceptance", () => {
  it("keeps paid AI disabled and refuses live cabinet generation", async () => {
    expect(isAiLiveEnabled()).toBe(false);
    expect(() => assertPaidAiAllowed()).toThrow(AccessError);

    const owner = await registerOwner("ai-live-off");
    const service = createAiService(prisma);
    await expect(
      service.generate(owner.userId, owner.workspaceId, {
        kind: "post",
        prompt: "Напиши пост",
        projectId: owner.projectId,
      }),
    ).rejects.toBeInstanceOf(AccessError);
    expect(await prisma.aIRequest.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
  });

  it("enforces the cabinet monthly AI limit on a deterministic provider", async () => {
    const owner = await registerOwner("ai-limit");
    const generate = vi.fn(async () => ({
      title: "Limit",
      body: "Deterministic body",
      items: [],
      raw: "",
      provider: "mock",
      model: "mock",
    }));
    const service = createAiService(prisma, {
      monthlyLimit: 1,
      provider: {
        name: "mock",
        model: "mock",
        imageModel: "none",
        ready: true,
        imageReady: false,
        generate,
        async generateImage() {
          throw new Error("no");
        },
      },
    });
    await service.generate(owner.userId, owner.workspaceId, {
      kind: "headline",
      prompt: "Первый запрос лимита",
      projectId: owner.projectId,
    });
    await expect(
      service.generate(owner.userId, owner.workspaceId, {
        kind: "headline",
        prompt: "Второй запрос лимита",
        projectId: owner.projectId,
      }),
    ).rejects.toBeInstanceOf(AccessError);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("isolates prompts, uses mock or template providers, and falls back without paid calls", async () => {
    const owner = await registerOwner("ai-studio");
    const kinds = studioPlatformOrder.map((platform) => promptKindFor(platform));
    expect(new Set(kinds).size).toBe(5);

    const liveGenerate = vi.fn(async () => {
      throw new Error("live generate");
    });
    const liveLike: AiProvider = {
      name: "openai",
      model: "gpt-test",
      imageModel: "none",
      ready: true,
      imageReady: false,
      generate: liveGenerate,
      async generateImage() {
        throw new Error("no");
      },
    };
    const template = await createStudioAiService(prisma, liveLike).generateForPlatform(
      owner.userId,
      owner.workspaceId,
      "zen",
      { title: "Дзен", brief: "Текст" },
    );
    expect(template.provider).toBe("template");
    expect(template.promptKind).toBe("studio:zen:v1");
    expect(liveGenerate).not.toHaveBeenCalled();

    const mock = mockProvider(async (input) => ({
      title: `Mock ${input.platform}`,
      body: `Body ${input.platform}`,
      items: [],
      raw: "",
      provider: "mock",
      model: "mock",
    }));
    for (const platform of studioPlatformOrder) {
      const result = await createStudioAiService(prisma, mock).generateForPlatform(
        owner.userId,
        owner.workspaceId,
        platform,
        { title: "Idea", brief: "Brief" },
      );
      expect(result.provider).toBe("mock");
      expect(result.promptKind).toBe(promptKindFor(platform));
      expect(result.body.length).toBeLessThanOrEqual(promptPackFor(platform).maxBodyLength);
    }

    const failing = mockProvider(async () => {
      throw new Error("mock_down");
    });
    const fallback = await createStudioAiService(prisma, failing).generateForPlatform(
      owner.userId,
      owner.workspaceId,
      "tiktok",
      { title: "Idea", brief: "Brief" },
    );
    expect(fallback.provider).toBe("template");

    const unconfigured = await createStudioAiService(prisma, createUnconfiguredAiProvider()).generateForPlatform(
      owner.userId,
      owner.workspaceId,
      "vk",
      { title: "Idea", brief: "Brief" },
    );
    expect(unconfigured.provider).toBe("template");
  });

  it("does not record paid usage for studio mock generation", async () => {
    const owner = await registerOwner("ai-usage");
    const ideas = createContentIdeaService(prisma);
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Usage",
      brief: "без оплаты",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const before = await prisma.aIRequest.count({ where: { workspaceId: owner.workspaceId } });
    await ideas.generateDraftContent(owner.userId, owner.workspaceId, owner.projectId, vk.id, mockProvider(async () => ({
      title: "Mock VK",
      body: "Mock body",
      items: [],
      raw: "",
      provider: "mock",
      model: "mock",
    })));
    const after = await prisma.aIRequest.count({ where: { workspaceId: owner.workspaceId } });
    expect(after).toBe(before);
  });
});
