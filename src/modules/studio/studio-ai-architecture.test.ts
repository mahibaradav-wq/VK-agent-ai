import { describe, expect, it, vi } from "vitest";

import { createStudioAiService } from "@/modules/studio/studio-ai-service";
import { promptKindFor, promptPackFor } from "@/modules/studio/studio-ai-prompts";
import { studioPlatformOrder } from "@/modules/studio/platforms";
import type { AiProvider } from "@/server/ai/types";
import { prisma } from "@/server/db/prisma";
import { createAuthService } from "@/modules/auth/auth-service";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");

async function registerOwner(label: string) {
  const address = `studio-ai.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address.trim().toLowerCase() },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  return { userId: user.id, workspaceId };
}

function liveProvider(generateFn: AiProvider["generate"]): AiProvider {
  return {
    name: "openai",
    model: "gpt-test",
    imageModel: "none",
    ready: true,
    imageReady: false,
    generate: generateFn,
    async generateImage() {
      throw new Error("no");
    },
  };
}

describe("studio AI architecture", () => {
  it("uses distinct promptKind and prompt packs per platform", () => {
    const kinds = studioPlatformOrder.map((platform) => promptKindFor(platform));
    expect(new Set(kinds).size).toBe(studioPlatformOrder.length);
    for (const platform of studioPlatformOrder) {
      const pack = promptPackFor(platform);
      expect(pack.system.length).toBeGreaterThan(20);
      expect(pack.maxBodyLength).toBeGreaterThan(0);
    }
  });

  it("uses template fallback for non-mock providers without calling generate", async () => {
    const owner = await registerOwner("template");
    const generate = vi.fn(async () => {
      throw new Error("must not call live");
    });
    const provider = liveProvider(generate);
    const service = createStudioAiService(prisma, provider);
    const result = await service.generateForPlatform(owner.userId, owner.workspaceId, "tiktok", {
      title: "T",
      brief: "B",
    });
    expect(result.provider).toBe("template");
    expect(result.promptKind).toBe("studio:tiktok:v1");
    expect(generate).not.toHaveBeenCalled();
  });

  it("uses mock provider when name is mock and falls back on errors", async () => {
    const owner = await registerOwner("mock");
    const ok: AiProvider = {
      name: "mock",
      model: "mock",
      imageModel: "none",
      ready: true,
      imageReady: false,
      async generate() {
        return {
          title: "Mocked",
          body: "Mock body для Instagram",
          items: [],
          raw: "",
          provider: "mock",
          model: "mock",
        };
      },
      async generateImage() {
        throw new Error("no");
      },
    };
    const service = createStudioAiService(prisma, ok);
    const mockResult = await service.generateForPlatform(owner.userId, owner.workspaceId, "instagram", {
      title: "I",
      brief: "brief",
    });
    expect(mockResult.provider).toBe("mock");
    expect(mockResult.promptKind).toBe("studio:instagram:v1");

    const failing: AiProvider = {
      ...ok,
      async generate() {
        throw new Error("provider_down");
      },
    };
    const fallback = await createStudioAiService(prisma, failing).generateForPlatform(
      owner.userId,
      owner.workspaceId,
      "instagram",
      { title: "I", brief: "brief" },
    );
    expect(fallback.provider).toBe("template");
    expect(fallback.promptKind).toBe("studio:instagram:v1");
  });
});