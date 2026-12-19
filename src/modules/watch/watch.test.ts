import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAiService } from "@/modules/ai/ai-service";
import { createAuthService } from "@/modules/auth/auth-service";
import { createMediaService } from "@/modules/media/media-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createWorkspaceService } from "@/modules/workspaces/workspace-service";
import { RECOMMENDED_WATCH_COMMUNITIES } from "@/modules/watch/recommended";
import { WATCH_IDEAS_KIND, createWatchService, ideaToAgentPrompt } from "@/modules/watch/watch-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { AiGenerateOutput, AiImageOutput, AiProvider } from "@/server/ai/types";
import type { VkApiResult, VkTransport } from "@/server/social/vk-api";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);
const workspaces = createWorkspaceService(prisma);
const VK_TOKEN = `vk1.a.${"A".repeat(80)}`;

function email(label: string) {
  return `${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function expectAccess(promise: Promise<unknown>, status: 400 | 403 | 404, message: RegExp) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status, message: expect.stringMatching(message) });
}

async function registerOwner(label: string) {
  const address = email(label);
  const result = await auth.register(address, "password123");
  expect(result.ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]?.workspaceId ?? "";
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { address, userId: user.id, workspaceId, projectId: project.id };
}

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

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const sampleImage: AiImageOutput = {
  bytes: png,
  mimeType: "image/png",
  provider: "scripted",
  model: "test-image",
};

function scriptedAi(
  output: AiGenerateOutput,
  image?: AiImageOutput,
): AiProvider & { prompts: string[]; imagePrompts: string[] } {
  const prompts: string[] = [];
  const imagePrompts: string[] = [];
  return {
    name: "scripted",
    model: "test-model",
    imageModel: image ? "test-image" : "none",
    ready: true,
    imageReady: Boolean(image),
    prompts,
    imagePrompts,
    async generate(input) {
      prompts.push(`${input.kind}:${input.platform}:${input.prompt}`);
      if (input.kind === "post") {
        return {
          title: "Специи на виду у всех",
          body: "Готовый пост для стены ВК про банки на кухне.",
          items: [],
          raw: "",
          provider: "scripted",
          model: "test-copy",
          inputTokens: 8,
          outputTokens: 16,
        };
      }
      return output;
    },
    async generateImage(input) {
      imagePrompts.push(input.prompt);
      if (!image) {
        throw new AccessError(400, "Для визуала подключите ChatGPT.");
      }
      return image;
    },
  };
}

describe("VK watch idea agent", () => {
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  let storageDir = "";

  beforeAll(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = "vk-watch-tests";
    await prisma.$connect();
    storageDir = await mkdtemp(path.join(os.tmpdir(), "polka-watch-"));
  });

  afterAll(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    await prisma.$disconnect();
  });

  it("rejects a VK password and does not invent ideas without a live wall", async () => {
    const owner = await registerOwner("watch-empty");
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 10, name: "Тест", type: "group" }] } },
      "wall.get": { ok: true, response: { count: 0, items: [] } },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, { provider: scriptedAi({ title: "нет", body: "", items: ["не должно появиться"], raw: "", provider: "scripted", model: "test" }) }),
    });

    await expectAccess(
      watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: "qwerty123", password: "secret" }),
      400,
      /Пароль ВКонтакте не принимается/,
    );
    await expectAccess(watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: "not-a-key" }), 400, /не ключ VK API/);
    await expectAccess(watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: "" }), 400, /активный проект/);

    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club10");
    await expectAccess(watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: "" }), 400, /активный проект/);
    await expectAccess(
      watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId }),
      400,
      /Не удалось прочитать посты/,
    );
  });

  it("reads community posts and sends an idea to the AI agent for a new VK draft and visual", async () => {
    const owner = await registerOwner("watch-ok");
    const activeProject = await projects.get(owner.userId, owner.workspaceId, owner.projectId);
    const leftover = await createMediaService(prisma, createLocalStorage(storageDir)).upload(
      owner.userId,
      owner.workspaceId,
      owner.projectId,
      { filename: "old-post.png", declaredType: "image/png", bytes: png },
    );
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 55, name: "Кухня", type: "group", screen_name: "club55" }] } },
      "wall.get": {
        ok: true,
        response: {
          count: 1,
          items: [
            {
              id: 7,
              owner_id: -55,
              date: 1731600000,
              text: "Пять ошибок хранения специй на кухне",
              likes: { count: 12 },
            },
          ],
        },
      },
    });
    const idea = "Специи на вид || Соседи пишут про хаос на полке || Куда деть 12 баночек за вечер";
    const provider = scriptedAi(
      {
        title: "Идеи по кухне",
        body: "По мотивам чужих стен, не копии.",
        items: [idea],
        raw: "",
        provider: "scripted",
        model: "test",
      },
      sampleImage,
    );
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider,
        storage: createLocalStorage(storageDir),
      }),
    });

    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    expect(vk.methods[0]).toBe("wall.get");
    const community = await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "vk.com/club55");
    expect(community.displayName).toBe("Кухня");
    expect(vk.methods).toContain("groups.getById");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, {
      brief: "Дом по полочкам",
      projectId: owner.projectId,
    });
    expect(collected.posts).toHaveLength(1);
    expect(collected.posts[0]?.text).toMatch(/специй/);
    expect(collected.request.kind).toBe(WATCH_IDEAS_KIND);
    expect(collected.request.items[0]).toMatch(/Специи/);
    expect(provider.prompts.some((entry) => entry.includes(`сообщества «${activeProject.name}»`))).toBe(true);

    const post = await watch.applyIdea(owner.userId, owner.workspaceId, collected.request.id, 0, owner.projectId);
    expect(post.targets.map((target) => target.platform)).toEqual(["vk"]);
    expect(await watch.listIdeas(owner.userId, owner.workspaceId, owner.projectId)).toEqual([]);
    expect((await createAiService(prisma, { provider, storage: createLocalStorage(storageDir) }).list(owner.userId, owner.workspaceId)).every((item) => item.kind !== WATCH_IDEAS_KIND)).toBe(true);
    expect(post.versions[0]?.title).toMatch(/Специи/);
    expect(post.versions[0]?.body).toMatch(/стены ВК/);
    expect(post.media).toHaveLength(1);
    expect(post.media[0]?.mediaId).not.toBe(leftover.id);
    expect(
      provider.prompts.some(
        (entry) => entry.startsWith("post:vk:") && entry.includes(ideaToAgentPrompt(idea, activeProject.name)),
      ),
    ).toBe(true);
    expect(provider.imagePrompts[0]).toContain("Специи на виду у всех");
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(2);
  });

  it("isolates watch ideas by project and prevents concurrent double consumption", async () => {
    const owner = await registerOwner("watch-project-scope");
    const otherProject = await projects.create(owner.userId, owner.workspaceId, { name: "Другой проект" });
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 33, name: "Тест", type: "group" }] } },
      "wall.get": {
        ok: true,
        response: { count: 1, items: [{ id: 1, owner_id: -33, date: 1731600000, text: "Организация специй" }] },
      },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider: scriptedAi({
          title: "Идеи",
          body: "Идеи для проекта",
          items: ["Первая идея || Почему || Хук", "Вторая идея || Почему || Хук"],
          raw: "",
          provider: "scripted",
          model: "test",
        }),
      }),
    });

    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club33");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId });

    expect(await watch.listIdeas(owner.userId, owner.workspaceId, otherProject.id)).toEqual([]);
    await expectAccess(
      watch.consumeIdea(owner.userId, owner.workspaceId, collected.request.id, 0, otherProject.id),
      403,
      /другому проекту/,
    );
    await expectAccess(
      watch.applyIdea(owner.userId, owner.workspaceId, collected.request.id, 0, otherProject.id),
      403,
      /другому проекту/,
    );

    const attempts = await Promise.allSettled([
      watch.consumeIdea(owner.userId, owner.workspaceId, collected.request.id, 0, owner.projectId),
      watch.consumeIdea(owner.userId, owner.workspaceId, collected.request.id, 0, owner.projectId),
    ]);
    expect(attempts.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((item) => item.status === "rejected")).toHaveLength(1);
    const remaining = await watch.listIdeas(owner.userId, owner.workspaceId, owner.projectId);
    expect(remaining[0]?.items).toEqual(["Вторая идея || Почему || Хук"]);
  });

  it("removes an idea when it goes to Studio and when it is dismissed", async () => {
    const owner = await registerOwner("watch-consume");
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 33, name: "Кухня", type: "group" }] } },
      "wall.get": { ok: true, response: { count: 1, items: [{ id: 1, owner_id: -33, date: 1731600000, text: "Полка" }] } },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider: scriptedAi({
          title: "Идеи",
          body: "По стене.",
          items: ["Первая || Почему || Хук", "Вторая || Почему || Хук"],
          raw: "",
          provider: "scripted",
          model: "test",
        }),
      }),
    });
    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club33");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId });
    const consumed = await watch.consumeIdea(owner.userId, owner.workspaceId, collected.request.id, 0, owner.projectId);
    expect(consumed).toMatch(/Первая/);
    const afterConsume = await watch.listIdeas(owner.userId, owner.workspaceId, owner.projectId);
    expect(afterConsume[0]?.items).toEqual(["Вторая || Почему || Хук"]);
    expect(await prisma.post.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);

    await watch.dismissIdea(owner.userId, owner.workspaceId, collected.request.id, 0, owner.projectId);
    expect(await watch.listIdeas(owner.userId, owner.workspaceId, owner.projectId)).toEqual([]);
  });

  it("does not copy a watch idea into a draft when ChatGPT cannot draw a visual", async () => {
    const owner = await registerOwner("watch-no-visual");
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 12, name: "Тест", type: "group" }] } },
      "wall.get": { ok: true, response: { count: 1, items: [{ id: 1, owner_id: -12, date: 1731600000, text: "Полка" }] } },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider: scriptedAi({
          title: "Идеи",
          body: "По стене.",
          items: ["Полка || Нужна тема || Хук"],
          raw: "",
          provider: "scripted",
          model: "test",
        }),
      }),
    });
    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club12");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId });
    await expectAccess(
      watch.applyIdea(owner.userId, owner.workspaceId, collected.request.id, 0, owner.projectId),
      400,
      /ChatGPT/,
    );
    expect(await prisma.post.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    expect(await prisma.mediaAsset.count({ where: { workspaceId: owner.workspaceId } })).toBe(0);
    expect((await watch.listIdeas(owner.userId, owner.workspaceId, owner.projectId))[0]?.items).toEqual([
      "Полка || Нужна тема || Хук",
    ]);
  });

  it("accepts a hex service key and falls back to club id when groups.getById is unavailable", async () => {
    const owner = await registerOwner("watch-service");
    const vk = scriptedVk({
      "groups.getById": { ok: false, error_code: 1051, error_msg: "Method is not available for this profile type" },
      "wall.get": {
        ok: true,
        response: { count: 1, items: [{ id: 1, owner_id: -77, date: 1731600000, text: "Полка для специй" }] },
      },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider: scriptedAi({
          title: "Идеи",
          body: "По стене.",
          items: ["Полка || Соседи пишут про специи || Куда поставить банки"],
          raw: "",
          provider: "scripted",
          model: "test",
        }),
      }),
    });
    const hexKey = "b".repeat(71);
    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: hexKey });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club77");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId });
    expect(collected.posts[0]?.text).toMatch(/специй/);
  });

  it("lists 20 unique recommended communities and can add them with a live wall mock", async () => {
    const sources = RECOMMENDED_WATCH_COMMUNITIES.map((item) => item.source);
    expect(sources).toHaveLength(20);
    expect(new Set(sources).size).toBe(20);

    const owner = await registerOwner("watch-recommended");
    const vk = scriptedVk({
      "groups.getById": (params) => {
        const screen = String(params.group_id);
        const digits = Number(screen.replace(/\D/g, "")) || Math.abs(Array.from(screen).reduce((sum, ch) => sum + ch.charCodeAt(0), 0));
        return { ok: true, response: { groups: [{ id: digits, name: screen, type: "group", screen_name: screen }] } };
      },
      "wall.get": { ok: true, response: { count: 1, items: [{ id: 1, owner_id: -1, date: 1731600000, text: "Полка" }] } },
    });
    const watch = createWatchService(prisma, { vk });
    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    const result = await watch.addRecommended(owner.userId, owner.workspaceId, owner.projectId);
    expect(result.added).toHaveLength(20);
    expect(result.skipped).toHaveLength(0);
  });

  it("rejects applying another workspace's watch idea", async () => {
    const owner = await registerOwner("watch-idor-a");
    const other = await registerOwner("watch-idor-b");
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 33, name: "Тест", type: "group" }] } },
      "wall.get": {
        ok: true,
        response: { count: 1, items: [{ id: 1, owner_id: -33, date: 1731600000, text: "Организация специй" }] },
      },
    });
    const watch = createWatchService(prisma, {
      vk,
      ai: createAiService(prisma, {
        provider: scriptedAi({
          title: "Идеи",
          body: "Идеи",
          items: ["Первая идея || Почему || Хук"],
          raw: "",
          provider: "scripted",
          model: "test",
        }),
      }),
    });
    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club33");
    const collected = await watch.collectIdeas(owner.userId, owner.workspaceId, { projectId: owner.projectId });
    await expectAccess(
      watch.applyIdea(other.userId, other.workspaceId, collected.request.id, 0, other.projectId),
      403,
      /другому рабочему пространству/,
    );
    await expectAccess(
      watch.consumeIdea(other.userId, owner.workspaceId, collected.request.id, 0, owner.projectId),
      404,
      /не найдено/,
    );
    expect((await watch.listIdeas(owner.userId, owner.workspaceId, owner.projectId))[0]?.items).toEqual([
      "Первая идея || Почему || Хук",
    ]);
  });

  it("blocks a Viewer from adding communities", async () => {
    const owner = await registerOwner("watch-acl");
    const viewer = await registerOwner("watch-viewer");
    await workspaces.addMember(owner.userId, owner.workspaceId, viewer.address, "Viewer");
    const watch = createWatchService(prisma, { vk: scriptedVk({}) });
    await expectAccess(watch.addCommunity(viewer.userId, owner.workspaceId, owner.projectId, "club1"), 403, /Недостаточно прав/);
  });
});
