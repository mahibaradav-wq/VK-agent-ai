import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAiService } from "@/modules/ai/ai-service";
import {
  attachPaidCalls,
  classifyFetchFailure,
  classifyPaidHttpOutcome,
  paidCallsForHttpClass,
} from "@/modules/ai/usage-units";
import { agentUsageUnits, studioReviseReserveUnits } from "@/modules/ai/visual";
import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createOpenAiCompatibleProvider } from "@/server/ai/openai-compatible";
import { OPENAI_REGION_MESSAGE } from "@/server/ai/errors";
import type { AiGenerateOutput, AiImageOutput, AiProvider } from "@/server/ai/types";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);

function email(label: string) {
  return `${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function expectAccess(promise: Promise<unknown>, status: 400 | 403 | 404, message: RegExp) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect((error as AccessError).status).toBe(status);
  expect((error as AccessError).message).toMatch(message);
}

async function registerOwner(label: string) {
  const address = email(label);
  const registered = await auth.register(address, "password123");
  expect(registered.ok).toBe(true);
  const mail = await prisma.devMailMessage.findFirstOrThrow({
    where: { to: address, kind: "verify_email" },
    orderBy: { createdAt: "desc" },
  });
  const token = mail.url!.split("token=")[1]!;
  await auth.verifyEmail(token);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address } });
  const membership = await prisma.workspaceMember.findFirstOrThrow({ where: { userId: user.id } });
  const project = await projects.create(user.id, membership.workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId: membership.workspaceId, projectId: project.id, address };
}

const sample: AiGenerateOutput = {
  title: "Борщ",
  body: "Текст поста для учёта.",
  items: [],
  raw: "{}",
  provider: "scripted",
  model: "test-model",
  paidCalls: 1,
};

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const sampleImage: AiImageOutput = {
  bytes: png,
  mimeType: "image/png",
  provider: "scripted",
  model: "test-image",
  paidCalls: 1,
};

function countingProvider(options?: {
  textCalls?: number[];
  failAfterTexts?: number;
  failImageAfter?: number;
  imageFailPaid?: number;
}): AiProvider & { chatCalls: number; imageCalls: number } {
  let textIndex = 0;
  let imageIndex = 0;
  const provider = {
    name: "counting",
    model: "count-model",
    imageModel: "count-image",
    ready: true,
    imageReady: true,
    chatCalls: 0,
    imageCalls: 0,
    async generate(_input: { kind: string }) {
      provider.chatCalls += 1;
      const paid = options?.textCalls?.[textIndex] ?? 1;
      textIndex += 1;
      if (options?.failAfterTexts != null && textIndex > options.failAfterTexts) {
        throw attachPaidCalls(new AccessError(400, "Падение после успешного текста."), options.imageFailPaid ?? 1);
      }
      return { ...sample, title: `${sample.title}-${textIndex}`, paidCalls: paid };
    },
    async generateImage() {
      provider.imageCalls += 1;
      imageIndex += 1;
      if (options?.failImageAfter != null && imageIndex > options.failImageAfter) {
        throw attachPaidCalls(
          new AccessError(400, "Падение после успешного визуала."),
          options.imageFailPaid ?? 1,
        );
      }
      return { ...sampleImage };
    },
  };
  return provider;
}

describe("AI usage accounting", () => {
  let storageDir = "";

  const previousLive = process.env.AI_LIVE_ENABLED;
  const previousLimit = process.env.AI_MONTHLY_HARD_LIMIT;

  beforeAll(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "polka-ai-usage-"));
    process.env.AI_LIVE_ENABLED = "true";
    process.env.AI_MONTHLY_HARD_LIMIT = "1000";
  });

  afterAll(async () => {
    if (previousLive === undefined) delete process.env.AI_LIVE_ENABLED;
    else process.env.AI_LIVE_ENABLED = previousLive;
    if (previousLimit === undefined) delete process.env.AI_MONTHLY_HARD_LIMIT;
    else process.env.AI_MONTHLY_HARD_LIMIT = previousLimit;
  });

  it("1) text generate reserves matching billed chat calls", async () => {
    const owner = await registerOwner("u1-text");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    await ai.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "суп на обед" });
    expect(provider.chatCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(1);
  });

  it("2) post + length revise bills both chat calls", async () => {
    const owner = await registerOwner("u2-revise");
    let calls = 0;
    const short = "коротко";
    const long = `${"На кухне каждый ящик должен работать на порядок и ритм. ".repeat(40)}Как вы организуете хранение?`;
    const provider = createOpenAiCompatibleProvider({
      apiKey: "sk-test-secret-key",
      baseUrl: "https://example.test/v1",
      model: "demo-mini",
      fetchImpl: async () => {
        calls += 1;
        const body = calls === 1 ? short : long;
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ title: "Полки", body, items: [] }) } }],
          }),
          { status: 200 },
        );
      },
    });
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    await ai.generate(owner.userId, owner.workspaceId, {
      kind: "post",
      prompt: "полки без хаоса",
      length: "long",
      platform: "vk",
    });
    expect(calls).toBe(2);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("3) Agent AI one platform: text + visual match mock call counts", async () => {
    const owner = await registerOwner("u3-agent1");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    expect(agentUsageUnits("image", undefined, 1)).toBe(3);
    await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "меню борща",
      platform: "telegram",
      projectId: owner.projectId,
    });
    expect(provider.chatCalls).toBe(1);
    expect(provider.imageCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("4) Agent AI two platforms bills both texts + visual", async () => {
    const owner = await registerOwner("u4-agent2");
    const provider = countingProvider({ textCalls: [1, 1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "полки без хаоса",
      platforms: ["telegram", "vk"],
      projectId: owner.projectId,
    });
    expect(provider.chatCalls).toBe(2);
    expect(provider.imageCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(3);
  });

  it("5) carousel bills one unit per card image", async () => {
    const owner = await registerOwner("u5-carousel");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 20, storage: createLocalStorage(storageDir) });
    await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "карусель полок",
      platform: "telegram",
      projectId: owner.projectId,
      visualKind: "carousel",
      carouselCount: 3,
    });
    expect(provider.imageCalls).toBe(3);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(4);
  });

  it("6) video bills one unit per frame image", async () => {
    const owner = await registerOwner("u6-video");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 20, storage: createLocalStorage(storageDir) });
    await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "ролик про полки",
      platform: "telegram",
      projectId: owner.projectId,
      visualKind: "video",
      videoSeconds: 4,
    });
    expect(provider.imageCalls).toBe(2);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(3);
  });

  it("7) revise text only bills text calls", async () => {
    const owner = await registerOwner("u7-rev-text");
    const provider = countingProvider({ textCalls: [1, 1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 20, storage: createLocalStorage(storageDir) });
    const composed = await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "исходный пост",
      platforms: ["telegram", "vk"],
      projectId: owner.projectId,
    });
    const before = (await ai.usage(owner.userId, owner.workspaceId)).used;
    expect(studioReviseReserveUnits({ rewriteText: true, rewriteVisual: false, platformCount: 2, slideCount: 1 })).toBe(4);
    provider.chatCalls = 0;
    provider.imageCalls = 0;
    await ai.reviseStudioCard(owner.userId, owner.workspaceId, {
      postId: composed.post.id,
      comment: "сделай теплее тон",
      rewrite: "text",
    });
    expect(provider.chatCalls).toBe(2);
    expect(provider.imageCalls).toBe(0);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(before + 2);
  });

  it("8) revise visual only bills image calls", async () => {
    const owner = await registerOwner("u8-rev-vis");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 20, storage: createLocalStorage(storageDir) });
    const composed = await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "исходный пост",
      platform: "telegram",
      projectId: owner.projectId,
    });
    const before = (await ai.usage(owner.userId, owner.workspaceId)).used;
    provider.chatCalls = 0;
    provider.imageCalls = 0;
    await ai.reviseStudioCard(owner.userId, owner.workspaceId, {
      postId: composed.post.id,
      comment: "другой ракурс полки",
      rewrite: "visual",
    });
    expect(provider.chatCalls).toBe(0);
    expect(provider.imageCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(before + 1);
  });

  it("9) revise both bills text and visual", async () => {
    const owner = await registerOwner("u9-rev-both");
    const provider = countingProvider({ textCalls: [1, 1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 20, storage: createLocalStorage(storageDir) });
    const composed = await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "исходный пост",
      platforms: ["telegram", "vk"],
      projectId: owner.projectId,
    });
    const before = (await ai.usage(owner.userId, owner.workspaceId)).used;
    provider.chatCalls = 0;
    provider.imageCalls = 0;
    await ai.reviseStudioCard(owner.userId, owner.workspaceId, {
      postId: composed.post.id,
      comment: "и текст и картинку",
      rewrite: "both",
    });
    expect(provider.chatCalls).toBe(2);
    expect(provider.imageCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(before + 3);
  });

  it("10) first API fail releases the whole reserve", async () => {
    const owner = await registerOwner("u10-fail0");
    const provider: AiProvider = {
      name: "fail-first",
      model: "x",
      imageModel: "x",
      ready: true,
      imageReady: true,
      async generate() {
        throw new AccessError(400, "Провайдер AI вернул ошибку 503.");
      },
      async generateImage() {
        throw new AccessError(400, "no image");
      },
    };
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    await expectAccess(
      ai.generate(owner.userId, owner.workspaceId, { kind: "headline", prompt: "скидка" }),
      400,
      /ошибку 503/,
    );
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(0);
  });

  it("11) fail after first success keeps the first charge", async () => {
    const owner = await registerOwner("u11-partial");
    const provider = countingProvider({ textCalls: [1], failAfterTexts: 1, imageFailPaid: 0 });
    // failAfterTexts:1 means second generate throws — agent two platforms
    const ai = createAiService(prisma, { provider, monthlyLimit: 20, storage: createLocalStorage(storageDir) });
    await expectAccess(
      ai.composeAgentPost(owner.userId, owner.workspaceId, {
        prompt: "два текста",
        platforms: ["telegram", "vk"],
        projectId: owner.projectId,
      }),
      400,
      /Падение после успешного текста/,
    );
    expect(provider.chatCalls).toBe(2);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(1);
  });

  it("12) DB save fail after paid success still keeps the charge", async () => {
    const owner = await registerOwner("u12-dbfail");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    const spy = vi.spyOn(prisma.aIRequest, "create").mockRejectedValueOnce(new Error("db down"));
    await expect(
      ai.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "суп" }),
    ).rejects.toThrow(/db down/);
    spy.mockRestore();
    expect(provider.chatCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(1);
  });

  it("13) replay via applyToPost does not double-charge", async () => {
    const owner = await registerOwner("u13-replay");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, { provider, monthlyLimit: 10, storage: createLocalStorage(storageDir) });
    const composed = await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "черновик агента",
      platform: "telegram",
      projectId: owner.projectId,
    });
    const used = (await ai.usage(owner.userId, owner.workspaceId)).used;
    await ai.applyToPost(owner.userId, owner.workspaceId, composed.request.id, owner.projectId);
    await ai.applyToPost(owner.userId, owner.workspaceId, composed.request.id, owner.projectId);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(used);
  });

  it("14) two parallel near-limit generates cannot exceed the workspace limit", async () => {
    const owner = await registerOwner("u14-parallel");
    const provider = countingProvider({ textCalls: [1, 1] });
    // Limit 2: each post reserves 2, so at most one can begin even if the other settles early.
    const ai = createAiService(prisma, { provider, monthlyLimit: 2, storage: createLocalStorage(storageDir) });
    const results = await Promise.allSettled([
      ai.generate(owner.userId, owner.workspaceId, {
        kind: "post",
        prompt: "параллель один длинный",
        length: "medium",
        platform: "vk",
      }),
      ai.generate(owner.userId, owner.workspaceId, {
        kind: "post",
        prompt: "параллель два длинный",
        length: "medium",
        platform: "vk",
      }),
    ]);
    const fulfilled = results.filter((item) => item.status === "fulfilled");
    const rejected = results.filter((item) => item.status === "rejected");
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBeLessThanOrEqual(2);
  });

  it("15) insufficient limit makes no provider API calls", async () => {
    const owner = await registerOwner("u15-nolimit");
    const provider = countingProvider();
    const ai = createAiService(prisma, { provider, monthlyLimit: 1, storage: createLocalStorage(storageDir) });
    await expectAccess(
      ai.composeAgentPost(owner.userId, owner.workspaceId, {
        prompt: "нужен запас",
        projectId: owner.projectId,
      }),
      400,
      /Агенту нужны до|Общий лимит AI/,
    );
    expect(provider.chatCalls).toBe(0);
    expect(provider.imageCalls).toBe(0);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(0);
  });

  it("16) provider fallback counts real paid calls from the failed attempt", async () => {
    const owner = await registerOwner("u16-fallback");
    let openaiCalls = 0;
    let backupCalls = 0;
    const openai: AiProvider = {
      name: "openai",
      model: "gpt",
      imageModel: "none",
      ready: true,
      imageReady: false,
      async generate() {
        openaiCalls += 1;
        throw attachPaidCalls(new AccessError(400, OPENAI_REGION_MESSAGE), 1);
      },
      async generateImage() {
        throw new AccessError(400, "no");
      },
    };
    const backup: AiProvider = {
      name: "backup",
      model: "backup-model",
      imageModel: "none",
      ready: true,
      imageReady: false,
      async generate() {
        backupCalls += 1;
        return { ...sample, provider: "backup", paidCalls: 1 };
      },
      async generateImage() {
        throw new AccessError(400, "no");
      },
    };
    const connections = {
      resolveProvider: async () => openai,
      listProviders: async () => [openai, backup],
      rememberError: async () => undefined,
      openaiRegionBlocked: async () => false,
    };
    const ai = createAiService(prisma, {
      connections: connections as never,
      monthlyLimit: 10,
      storage: createLocalStorage(storageDir),
    });
    await ai.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "полка" });
    expect(openaiCalls).toBe(1);
    expect(backupCalls).toBe(1);
    // Failed openai attempt (1) + backup success (1); reserve grows to cover both.
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });
});

describe("AI fallback reservation gate", () => {
  let storageDir = "";
  const previousLive = process.env.AI_LIVE_ENABLED;
  const previousLimit = process.env.AI_MONTHLY_HARD_LIMIT;

  beforeAll(async () => {
    storageDir = await mkdtemp(path.join(os.tmpdir(), "polka-ai-fallback-"));
    process.env.AI_LIVE_ENABLED = "true";
    process.env.AI_MONTHLY_HARD_LIMIT = "1000";
  });

  afterAll(async () => {
    if (previousLive === undefined) delete process.env.AI_LIVE_ENABLED;
    else process.env.AI_LIVE_ENABLED = previousLive;
    if (previousLimit === undefined) delete process.env.AI_MONTHLY_HARD_LIMIT;
    else process.env.AI_MONTHLY_HARD_LIMIT = previousLimit;
  });

  function dualProviders(options?: { firstPaid?: number; backupPaid?: number; backupFail?: boolean }) {
    let openaiCalls = 0;
    let backupCalls = 0;
    const firstPaid = options?.firstPaid ?? 1;
    const backupPaid = options?.backupPaid ?? 1;
    const openai: AiProvider = {
      name: "openai",
      model: "gpt",
      imageModel: "img",
      ready: true,
      imageReady: true,
      async generate() {
        openaiCalls += 1;
        throw attachPaidCalls(new AccessError(400, OPENAI_REGION_MESSAGE), firstPaid);
      },
      async generateImage() {
        openaiCalls += 1;
        throw attachPaidCalls(new AccessError(400, OPENAI_REGION_MESSAGE), firstPaid);
      },
    };
    const backup: AiProvider = {
      name: "backup",
      model: "backup-model",
      imageModel: "backup-img",
      ready: true,
      imageReady: true,
      async generate() {
        backupCalls += 1;
        if (options?.backupFail) {
          throw attachPaidCalls(new AccessError(400, "backup down"), backupPaid);
        }
        return { ...sample, provider: "backup", paidCalls: backupPaid };
      },
      async generateImage() {
        backupCalls += 1;
        if (options?.backupFail) {
          throw attachPaidCalls(new AccessError(400, "backup image down"), backupPaid);
        }
        return { ...sampleImage, provider: "backup", paidCalls: backupPaid };
      },
    };
    const connections = {
      resolveProvider: async () => openai,
      listProviders: async () => [openai, backup],
      rememberError: async () => undefined,
      openaiRegionBlocked: async () => false,
    };
    return { openaiCalls: () => openaiCalls, backupCalls: () => backupCalls, connections };
  }

  it("classifies HTTP vs network paid outcomes conservatively", () => {
    expect(paidCallsForHttpClass(classifyPaidHttpOutcome({ httpReached: true }))).toBe(1);
    expect(paidCallsForHttpClass(classifyPaidHttpOutcome({ requestNeverSent: true }))).toBe(0);
    // Unknown / timeout / disconnect without proof → bill 1 (do not undercount).
    expect(paidCallsForHttpClass(classifyPaidHttpOutcome({}))).toBe(1);
    expect(paidCallsForHttpClass(classifyFetchFailure(Object.assign(new Error("aborted"), { name: "AbortError" })))).toBe(
      1,
    );
    expect(
      paidCallsForHttpClass(
        classifyFetchFailure(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })),
      ),
    ).toBe(0);
  });

  it("fallback with enough limit charges failed attempt + success", async () => {
    const owner = await registerOwner("fb-enough");
    const dual = dualProviders();
    const ai = createAiService(prisma, {
      connections: dual.connections as never,
      monthlyLimit: 5,
      storage: createLocalStorage(storageDir),
    });
    await ai.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "запас есть" });
    expect(dual.openaiCalls()).toBe(1);
    expect(dual.backupCalls()).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("fallback with insufficient limit refuses before second provider", async () => {
    const owner = await registerOwner("fb-nolimit");
    const dual = dualProviders();
    // ideas reserves 1; first paid failure fills it; second attempt cannot grow.
    const ai = createAiService(prisma, {
      connections: dual.connections as never,
      monthlyLimit: 1,
      storage: createLocalStorage(storageDir),
    });
    await expectAccess(
      ai.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "нет запаса" }),
      400,
      /лимит AI|исчерпан/i,
    );
    expect(dual.openaiCalls()).toBe(1);
    expect(dual.backupCalls()).toBe(0);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(1);
  });

  it("failed first provider with actual spend keeps the charge", async () => {
    const owner = await registerOwner("fb-first-spend");
    const dual = dualProviders({ backupFail: true });
    const ai = createAiService(prisma, {
      connections: dual.connections as never,
      monthlyLimit: 5,
      storage: createLocalStorage(storageDir),
    });
    await expectAccess(
      ai.generate(owner.userId, owner.workspaceId, { kind: "headline", prompt: "оба падают" }),
      400,
      /backup down|регион|OpenAI|лимит/i,
    );
    expect(dual.openaiCalls()).toBe(1);
    expect(dual.backupCalls()).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("successful second provider after billable first failure", async () => {
    const owner = await registerOwner("fb-second-ok");
    const dual = dualProviders({ firstPaid: 1, backupPaid: 1 });
    const ai = createAiService(prisma, {
      connections: dual.connections as never,
      monthlyLimit: 4,
      storage: createLocalStorage(storageDir),
    });
    const row = await ai.generate(owner.userId, owner.workspaceId, { kind: "cta", prompt: "кнопка" });
    expect(row.provider).toBe("backup");
    expect(dual.backupCalls()).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("partial multi-image error keeps successful frames charged", async () => {
    const owner = await registerOwner("fb-partial-img");
    let images = 0;
    const provider = countingProvider({ textCalls: [1] });
    const original = provider.generateImage.bind(provider);
    provider.generateImage = async (input) => {
      images += 1;
      if (images === 1) {
        return original(input);
      }
      throw attachPaidCalls(new AccessError(400, "второй кадр упал"), 1);
    };
    const ai = createAiService(prisma, {
      provider,
      monthlyLimit: 20,
      storage: createLocalStorage(storageDir),
    });
    await expectAccess(
      ai.composeAgentPost(owner.userId, owner.workspaceId, {
        prompt: "карусель с обрывом",
        platform: "telegram",
        projectId: owner.projectId,
        visualKind: "carousel",
        carouselCount: 3,
      }),
      400,
      /второй кадр упал/,
    );
    // text (1) + first image (1) + failed second image attempt (1) = 3; third never starts.
    expect(images).toBe(2);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(3);
  });

  it("error after successful text keeps text charge and skips unpaid visuals", async () => {
    const owner = await registerOwner("fb-text-then-fail");
    const provider = countingProvider({ textCalls: [1], failImageAfter: 0, imageFailPaid: 1 });
    const ai = createAiService(prisma, {
      provider,
      monthlyLimit: 10,
      storage: createLocalStorage(storageDir),
    });
    await expectAccess(
      ai.composeAgentPost(owner.userId, owner.workspaceId, {
        prompt: "текст есть картинка нет",
        platform: "telegram",
        projectId: owner.projectId,
      }),
      400,
      /Падение после успешного визуала/,
    );
    expect(provider.chatCalls).toBe(1);
    expect(provider.imageCalls).toBe(1);
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("parallel fallbacks at limit boundary cannot exceed the workspace limit", async () => {
    const owner = await registerOwner("fb-parallel");
    const make = () => dualProviders();
    const a = make();
    const b = make();
    // Each path needs 2 units (fail+success). Limit 3 → at most one full fallback success.
    const aiA = createAiService(prisma, {
      connections: a.connections as never,
      monthlyLimit: 3,
      storage: createLocalStorage(storageDir),
    });
    const aiB = createAiService(prisma, {
      connections: b.connections as never,
      monthlyLimit: 3,
      storage: createLocalStorage(storageDir),
    });
    const results = await Promise.allSettled([
      aiA.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "параллель A" }),
      aiB.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "параллель B" }),
    ]);
    const ok = results.filter((item) => item.status === "fulfilled").length;
    const bad = results.filter((item) => item.status === "rejected").length;
    expect(ok + bad).toBe(2);
    expect(ok).toBeLessThanOrEqual(1);
    expect((await aiA.usage(owner.userId, owner.workspaceId)).used).toBeLessThanOrEqual(3);
  });

  it("released unused reserve matches actual calls after success", async () => {
    const owner = await registerOwner("fb-release");
    const provider = countingProvider({ textCalls: [1] });
    const ai = createAiService(prisma, {
      provider,
      monthlyLimit: 10,
      storage: createLocalStorage(storageDir),
    });
    // Agent reserves 3 (2 text + 1 image) but scripted text spends 1 → used ends at 2.
    await ai.composeAgentPost(owner.userId, owner.workspaceId, {
      prompt: "отпустить лишнее",
      platform: "telegram",
      projectId: owner.projectId,
    });
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(2);
  });

  it("no stuck reserve after failed op settles", async () => {
    const owner = await registerOwner("fb-unstuck");
    let calls = 0;
    const provider: AiProvider = {
      name: "boom-then-ok",
      model: "x",
      imageModel: "x",
      ready: true,
      imageReady: true,
      async generate() {
        calls += 1;
        if (calls === 1) {
          throw attachPaidCalls(new AccessError(400, "сразу отказ"), 0);
        }
        return { ...sample, paidCalls: 1 };
      },
      async generateImage() {
        throw new AccessError(400, "no");
      },
    };
    const ai = createAiService(prisma, {
      provider,
      monthlyLimit: 5,
      storage: createLocalStorage(storageDir),
    });
    await expectAccess(
      ai.generate(owner.userId, owner.workspaceId, { kind: "ideas", prompt: "без траты" }),
      400,
      /сразу отказ/,
    );
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(0);
    await ai.generate(owner.userId, owner.workspaceId, {
      kind: "ideas",
      prompt: "после сбоя снова можно",
    });
    expect((await ai.usage(owner.userId, owner.workspaceId)).used).toBe(1);
  });
});
