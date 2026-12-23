import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createCalendarService } from "@/modules/calendar/calendar-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { aggregatePostStatus } from "@/modules/publishing/aggregate";
import { nextBackoffMs } from "@/modules/publishing/backoff";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPublishService } from "@/modules/publishing/publish-service";
import { publishNowMessage } from "@/modules/publishing/summary";
import { createWorkspaceService } from "@/modules/workspaces/workspace-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createUnconfiguredQueue } from "@/server/queue/unconfigured-queue";
import { createAdapterRegistry } from "@/server/social";
import type { PublishInput, PublishOutcome, SocialAdapter } from "@/server/social";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const calendar = createCalendarService(prisma);
const workspaces = createWorkspaceService(prisma);
const collab = createCollaborationService(prisma);

function email(label: string) {
  return `${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function expectAccess(promise: Promise<unknown>, status: 400 | 403 | 404 | 409, message: RegExp) {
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

function scripted(platform: string, script: PublishOutcome[] | ((n: number) => PublishOutcome)): SocialAdapter & { calls: number } {
  const adapter = {
    platform,
    calls: 0,
    async publish() {
      adapter.calls += 1;
      if (typeof script === "function") {
        return script(adapter.calls);
      }
      return script[Math.min(adapter.calls - 1, script.length - 1)] ?? script[0]!;
    },
  };
  return adapter;
}

async function draftWithTargets(
  owner: { userId: string; workspaceId: string; projectId: string },
  platforms: string[],
  title = "Очередь",
) {
  const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, title);
  await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
    title,
    body: "Текст для очереди",
    platforms,
    mediaIds: [],
  });
  return created;
}

async function approveCurrent(owner: { userId: string; workspaceId: string }, postId: string) {
  await collab.submitForApproval(owner.userId, owner.workspaceId, postId);
  await collab.approve(owner.userId, owner.workspaceId, postId);
}

describe("publish aggregation helpers", () => {
  it("aggregates post status from targets and computes backoff", () => {
    expect(aggregatePostStatus([{ status: "published" }, { status: "published" }])).toBe("published");
    expect(aggregatePostStatus([{ status: "published" }, { status: "queued" }])).toBe("queued");
    expect(aggregatePostStatus([{ status: "published" }, { status: "failed" }])).toBe("failed");
    expect(aggregatePostStatus([{ status: "published" }, { status: "requires_manual_check" }])).toBe(
      "requires_manual_check",
    );
    expect(nextBackoffMs(1, [10, 20, 40])).toBe(10);
    expect(nextBackoffMs(3, [10, 20, 40])).toBe(40);
    expect(nextBackoffMs(9, [10, 20, 40])).toBe(40);
  });

  it("says which network already went out when the other failed", () => {
    const mixed = publishNowMessage({
      status: "failed",
      lastError: "vk: vk_photo_user_token: нет карусели",
      post: {
        targets: [
          { platform: "telegram", status: "published", lastError: null },
          { platform: "vk", status: "failed", lastError: "vk_photo_user_token: нет карусели" },
        ],
      },
      attempts: [{ kind: "success", errorCode: null, errorMessage: null }],
    });
    expect(mixed.status).toBe("invalid");
    expect(mixed.message).toMatch(/Telegram уже выш/);
    expect(mixed.message).toMatch(/ВКонтакте/);
  });
});

describe("publishing queue", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("enqueues once per version and does not fake a successful social publish", async () => {
    const owner = await registerOwner("pub-idemp");
    const post = await draftWithTargets(owner, ["vk", "telegram"]);
    await approveCurrent(owner, post.id);
    const queue = createInlineQueue();
    const publishing = createPublishService(prisma, { queue });

    const first = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const second = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    expect(second.id).toBe(first.id);
    expect(await prisma.publishJob.count({ where: { postId: post.id } })).toBe(1);
    expect(queue.jobs).toHaveLength(2);

    await publishing.processJob(first.id, "worker-a");
    const processed = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(processed.status).toBe("failed");
    expect(processed.targets.every((target) => target.status === "failed")).toBe(true);
    expect(processed.targets.every((target) => target.lastError?.includes("integration_not_configured"))).toBe(true);
    expect(await prisma.publishAttempt.count({ where: { jobId: first.id } })).toBe(2);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: first.id } })).status).toBe("failed");
  });

  it("retries only temporary failures and never resends a successful target", async () => {
    const owner = await registerOwner("pub-partial");
    const post = await draftWithTargets(owner, ["vk", "telegram"], "Частичный успех");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "success", externalId: "vk-1" }]);
    const telegram = scripted("telegram", [
      { kind: "temporary_failure", code: "rate_limit", message: "Подождите" },
      { kind: "success", externalId: "tg-2" },
    ]);
    const queue = createInlineQueue();
    const publishing = createPublishService(prisma, {
      queue,
      adapters: createAdapterRegistry([vk, telegram]),
      backoff: [5, 10, 20],
    });

    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const t0 = new Date("2026-10-14T12:00:00.000Z");
    await publishing.processJob(job.id, "worker-b", t0);

    const afterFirst = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(afterFirst.status).toBe("queued");
    expect(afterFirst.targets.find((target) => target.platform === "vk")?.status).toBe("published");
    expect(afterFirst.targets.find((target) => target.platform === "telegram")?.status).toBe("queued");
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);

    const waiting = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(waiting.status).toBe("pending");
    expect(waiting.nextAttemptAt?.toISOString()).toBe("2026-10-14T12:00:00.005Z");

    await publishing.processJob(job.id, "worker-b", t0);
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);

    const t1 = new Date("2026-10-14T12:00:00.005Z");
    await publishing.processJob(job.id, "worker-b", t1);
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(2);

    const done = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(done.status).toBe("published");
    expect(done.targets.every((target) => target.status === "published")).toBe(true);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
  });

  it("moves unknown adapter results to requires_manual_check and does not auto-retry them", async () => {
    const owner = await registerOwner("pub-unknown");
    const post = await draftWithTargets(owner, ["vk"]);
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "unknown", code: "timeout", message: "Нет ответа" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "worker-c");
    const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } });
    expect(target.status).toBe("requires_manual_check");
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("requires_manual_check");
    expect(vk.calls).toBe(1);

    await expectAccess(
      publishing.enqueue(owner.userId, owner.workspaceId, post.id),
      400,
      /неопределённые цели повторно не отправляются/,
    );
    expect(vk.calls).toBe(1);
  });

  it("keeps Telegram published and parks VK for a manual photo without retrying either", async () => {
    const owner = await registerOwner("pub-vk-manual");
    const post = await draftWithTargets(owner, ["vk", "telegram"], "Ручной ВК");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "vk_manual_photo", message: "Скачайте JPEG и выложите пост во ВКонтакте вручную." },
    ]);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "tg-7" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "worker-manual");
    const stored = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(stored.status).toBe("requires_manual_check");
    expect(stored.targets.find((target) => target.platform === "telegram")?.status).toBe("published");
    expect(stored.targets.find((target) => target.platform === "vk")?.status).toBe("requires_manual_check");
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("requires_manual_check");
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);

    await expectAccess(
      publishing.enqueue(owner.userId, owner.workspaceId, post.id),
      400,
      /неопределённые цели повторно не отправляются/,
    );
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);

    const confirmed = await publishing.confirmManualVk(owner.userId, owner.workspaceId, post.id);
    expect(confirmed.status).toBe("published");
    expect(confirmed.targets.every((target) => target.status === "published")).toBe(true);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
    await publishing.confirmManualVk(owner.userId, owner.workspaceId, post.id);
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);
  });

  it("finishes a leftover publish job when VK was already marked published by hand", async () => {
    const owner = await registerOwner("pub-vk-manual-replay");
    const post = await draftWithTargets(owner, ["vk", "telegram"], "Повторный confirm");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "unknown", code: "vk_manual_photo", message: "вручную" }]);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "tg-8" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "worker-manual-replay");
    const vkTarget = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
    await prisma.postTarget.update({
      where: { id: vkTarget.id },
      data: { status: "published", externalId: "manual", lastError: null },
    });
    await prisma.post.update({ where: { id: post.id }, data: { status: "failed" } });
    await prisma.publishJob.update({
      where: { id: job.id },
      data: { status: "requires_manual_check", lastError: "застряла после ручной отметки" },
    });

    const confirmed = await publishing.confirmManualVk(owner.userId, owner.workspaceId, post.id);
    expect(confirmed.status).toBe("published");
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);
  });

  it("blocks a second publishNow after an unknown VK outcome instead of blind-resending", async () => {
    const owner = await registerOwner("pub-now-blocked");
    const post = await draftWithTargets(owner, ["vk"], "Повтор");
    const vk = scripted("vk", [
      { kind: "unknown", code: "network_unknown", message: "Сеть до загрузчика документов VK недоступна." },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    await publishing.publishNow(owner.userId, owner.workspaceId, post.id);
    expect((await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } })).status).toBe(
      "requires_manual_check",
    );

    await expectAccess(
      publishing.publishNow(owner.userId, owner.workspaceId, post.id),
      409,
      /заблокирован/,
    );
    expect(vk.calls).toBe(1);
    expect((await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } })).status).toBe(
      "requires_manual_check",
    );
  });

  it("does not adapter-publish unknown targets when a pending job is processed again", async () => {
    const owner = await registerOwner("pub-queue-replay");
    const post = await draftWithTargets(owner, ["telegram"], "Повтор очереди");
    await approveCurrent(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "unknown", code: "timeout", message: "Ответ потерян" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "worker-1");
    expect(telegram.calls).toBe(1);
    expect((await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } })).status).toBe(
      "requires_manual_check",
    );

    await prisma.publishJob.update({
      where: { id: job.id },
      data: { status: "pending", nextAttemptAt: null, claimedAt: null, claimedBy: null },
    });
    await publishing.processJob(job.id, "worker-2");
    expect(telegram.calls).toBe(1);
  });

  it("claims a job atomically so only one worker processes it", async () => {
    const owner = await registerOwner("pub-claim");
    const post = await draftWithTargets(owner, ["vk"]);
    await approveCurrent(owner, post.id);
    const publishing = createPublishService(prisma, { queue: createInlineQueue() });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const [first, second] = await Promise.all([
      publishing.claim(job.id, "w-1"),
      publishing.claim(job.id, "w-2"),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await prisma.publishJob.count({ where: { id: job.id, status: "claimed" } })).toBe(1);
  });

  it("blocks a Viewer and a spoofed postId, and rejects an unconfigured Redis dispatcher as success", async () => {
    const owner = await registerOwner("pub-acl");
    const other = await registerOwner("pub-other");
    const viewer = await registerOwner("pub-viewer");
    await workspaces.addMember(owner.userId, owner.workspaceId, viewer.address, "Viewer");
    const post = await draftWithTargets(owner, ["vk"], "Права очереди");
    await approveCurrent(owner, post.id);
    const publishing = createPublishService(prisma, { queue: createInlineQueue() });

    await expectAccess(publishing.enqueue(viewer.userId, owner.workspaceId, post.id), 403, /Недостаточно прав/);
    await expectAccess(
      publishing.enqueue(other.userId, other.workspaceId, post.id),
      403,
      /другому рабочему пространству/,
    );
    await expectAccess(publishing.list(other.userId, owner.workspaceId), 404, /не найдено/);

    const unsafe = createPublishService(prisma, { queue: createUnconfiguredQueue() });
    const lonely = await draftWithTargets(owner, ["telegram"], "Без Redis");
    await approveCurrent(owner, lonely.id);
    await expectAccess(
      unsafe.enqueue(owner.userId, owner.workspaceId, lonely.id),
      400,
      /требуется настройка интеграции Redis/,
    );
    const stored = await prisma.post.findUniqueOrThrow({ where: { id: lonely.id } });
    expect(stored.status).toBe("queued");
    expect(stored.status).not.toBe("published");
  });

  it("enqueues a due schedule without publishing to a real network", async () => {
    const owner = await registerOwner("pub-due");
    const created = await calendar.createOnDate(owner.userId, owner.workspaceId, owner.projectId, {
      date: "2026-01-01",
      timezone: "Europe/Moscow",
      title: "Просроченный слот",
    });
    await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
      title: "Просроченный слот",
      body: "Автопостинг",
      platforms: ["vk"],
      mediaIds: [],
    });
    await approveCurrent(owner, created.id);
    await calendar.schedule(owner.userId, owner.workspaceId, created.id, {
      localDateTime: "2026-01-01T12:00",
      timezone: "Europe/Moscow",
    });

    const queue = createInlineQueue();
    const publishing = createPublishService(prisma, { queue });
    const jobs = await publishing.enqueueDueSchedules(new Date("2026-10-14T12:00:00.000Z"));
    expect(jobs.some((job) => job.postId === created.id)).toBe(true);
    expect((await prisma.post.findUniqueOrThrow({ where: { id: created.id } })).status).toBe("queued");
    expect(queue.jobs.length).toBeGreaterThan(0);
  });

  it("lets an Owner publish a draft immediately without a separate approval click", async () => {
    const owner = await registerOwner("pub-now");
    const post = await draftWithTargets(owner, ["telegram"], "Сразу в Telegram");
    const telegram = scripted("telegram", [{ kind: "success", externalId: "42" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram]),
    });

    const job = await publishing.publishNow(owner.userId, owner.workspaceId, post.id);
    const stored = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });

    expect(telegram.calls).toBe(1);
    expect(stored.status).toBe("published");
    expect(stored.targets[0]?.status).toBe("published");
    expect(job?.attempts[0]?.kind).toBe("success");
  });

  it("does not publish an empty draft immediately", async () => {
    const owner = await registerOwner("pub-now-empty");
    const post = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Пусто");
    const publishing = createPublishService(prisma, { queue: createInlineQueue() });

    await expectAccess(
      publishing.publishNow(owner.userId, owner.workspaceId, post.id),
      400,
      /Сохраните заголовок и текст/,
    );
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).status).toBe("draft");
  });

  it("does not let an Editor skip approval via publishNow", async () => {
    const owner = await registerOwner("pub-now-own");
    const editor = await registerOwner("pub-now-ed");
    await workspaces.addMember(owner.userId, owner.workspaceId, editor.address, "Editor");
    const post = await draftWithTargets(owner, ["telegram"], "Только Owner");
    const publishing = createPublishService(prisma, { queue: createInlineQueue() });

    await expectAccess(
      publishing.publishNow(editor.userId, owner.workspaceId, post.id),
      403,
      /Owner и Admin/,
    );
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).status).toBe("draft");
  });

  it("does not mark a VK-only draft published without a community token", async () => {
    const owner = await registerOwner("pub-now-vk");
    const post = await draftWithTargets(owner, ["vk"], "Стена");
    const publishing = createPublishService(prisma, { queue: createInlineQueue() });

    const job = await publishing.publishNow(owner.userId, owner.workspaceId, post.id);
    const stored = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(job.status).toBe("failed");
    expect(stored.status).toBe("failed");
    expect(stored.targets.map((target) => `${target.platform}:${target.status}`)).toEqual(["vk:failed"]);
    expect(stored.targets[0]?.lastError).toMatch(/integration_not_configured|ключ/);
  });

  it("publishes a VK-only draft to the VK adapter on publishNow", async () => {
    const owner = await registerOwner("pub-now-vk-live");
    const post = await draftWithTargets(owner, ["vk"], "Стена ВК");
    const vk = scripted("vk", [{ kind: "success", externalId: "88" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });

    await publishing.publishNow(owner.userId, owner.workspaceId, post.id);
    const stored = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(vk.calls).toBe(1);
    expect(stored.status).toBe("published");
    expect(stored.targets.find((target) => target.platform === "vk")?.status).toBe("published");
  });

  it("publishes both VK and Telegram on publishNow when both are live", async () => {
    const owner = await registerOwner("pub-now-both");
    const post = await draftWithTargets(owner, ["vk", "telegram"], "Смешанный");
    const vk = scripted("vk", [{ kind: "success", externalId: "vk-ok" }]);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "42" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });

    const job = await publishing.publishNow(owner.userId, owner.workspaceId, post.id);
    const stored = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });

    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);
    expect(stored.status).toBe("published");
    expect(stored.targets.find((target) => target.platform === "vk")?.status).toBe("published");
    expect(stored.targets.find((target) => target.platform === "telegram")?.status).toBe("published");
    expect(job?.status).toBe("completed");
  });

  it("sends Telegram and VK their own copy", async () => {
    const owner = await registerOwner("pub-variants");
    const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "ТГ заголовок");
    await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
      title: "ТГ заголовок",
      body: "Текст для канала",
      platforms: ["telegram", "vk"],
      variants: {
        telegram: { title: "ТГ заголовок", body: "Текст для канала" },
        vk: { title: "ВК заголовок", body: "Текст для стены" },
      },
      mediaIds: [],
    });
    const titles: Record<string, string> = {};
    const bodies: Record<string, string> = {};
    function capture(platform: string): SocialAdapter {
      return {
        platform,
        async publish(input: PublishInput) {
          titles[platform] = input.title;
          bodies[platform] = input.body;
          return { kind: "success", externalId: `${platform}-ok` };
        },
      };
    }
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([capture("vk"), capture("telegram")]),
    });
    await publishing.publishNow(owner.userId, owner.workspaceId, created.id);
    expect(titles).toEqual({ telegram: "ТГ заголовок", vk: "ВК заголовок" });
    expect(bodies).toEqual({ telegram: "Текст для канала", vk: "Текст для стены" });
  });

  it("parks a stale processing job for manual verification instead of risking a duplicate post", async () => {
    const owner = await registerOwner("pub-stale");
    const post = await draftWithTargets(owner, ["vk"], "Завис");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "success", externalId: "must-not-send" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const stale = new Date("2026-10-14T12:00:00.000Z");
    await prisma.publishJob.update({
      where: { id: job.id },
      data: { status: "processing", claimedAt: stale, claimedBy: "dead-worker", attemptCount: 1 },
    });
    await prisma.post.update({ where: { id: post.id }, data: { status: "publishing" } });
    await prisma.postTarget.updateMany({ where: { postId: post.id }, data: { status: "publishing" } });

    const later = new Date("2026-10-14T12:05:00.000Z");
    const results = await publishing.processDueJobs("worker-recover", later, owner.workspaceId);
    expect(results).toHaveLength(0);
    expect(vk.calls).toBe(0);
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).status).toBe("requires_manual_check");
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("requires_manual_check");
    expect((await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } })).status).toBe("requires_manual_check");
    await expectAccess(
      publishing.enqueue(owner.userId, owner.workspaceId, post.id),
      400,
      /неопределённые цели повторно не отправляются/,
    );
    expect(vk.calls).toBe(0);
  });

  it("reclaims a stale claimed job because no external publish has started", async () => {
    const owner = await registerOwner("pub-stale-queued");
    const post = await draftWithTargets(owner, ["telegram"], "Завис до отправки");
    await approveCurrent(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "must-not-send" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await prisma.publishJob.update({
      where: { id: job.id },
      data: {
        status: "claimed",
        claimedAt: new Date("2026-10-14T12:00:00.000Z"),
        claimedBy: "dead-worker",
        attemptCount: 1,
      },
    });
    await prisma.post.update({ where: { id: post.id }, data: { status: "queued" } });

    const results = await publishing.processDueJobs("worker-recover-queued", new Date("2026-10-14T12:05:00.000Z"), owner.workspaceId);
    expect(results.some((item) => !item.skipped)).toBe(true);
    expect(telegram.calls).toBe(1);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
    const stored = await prisma.post.findUniqueOrThrow({ where: { id: post.id }, include: { targets: true } });
    expect(stored.status).toBe("published");
    expect(stored.targets[0]?.status).toBe("published");
  });

  it("keeps an already published Telegram target when a stale VK send is parked", async () => {
    const owner = await registerOwner("pub-stale-mixed");
    const post = await draftWithTargets(owner, ["vk", "telegram"], "Смешанный завис");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "success", externalId: "must-not-send" }]);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "must-not-send" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await prisma.publishJob.update({
      where: { id: job.id },
      data: {
        status: "processing",
        claimedAt: new Date("2026-10-14T12:00:00.000Z"),
        claimedBy: "dead-worker",
        attemptCount: 1,
      },
    });
    await prisma.post.update({ where: { id: post.id }, data: { status: "publishing" } });
    await prisma.postTarget.update({
      where: { id: (await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "telegram" } })).id },
      data: { status: "published", externalId: "tg-kept" },
    });
    await prisma.postTarget.update({
      where: { id: (await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } })).id },
      data: { status: "publishing" },
    });

    await publishing.processDueJobs("worker-recover-mixed", new Date("2026-10-14T12:05:00.000Z"), owner.workspaceId);
    const stored = await prisma.post.findUniqueOrThrow({ where: { id: post.id }, include: { targets: true } });
    expect(stored.status).toBe("requires_manual_check");
    expect(stored.targets.find((target) => target.platform === "telegram")?.status).toBe("published");
    expect(stored.targets.find((target) => target.platform === "vk")?.status).toBe("requires_manual_check");
    expect(vk.calls).toBe(0);
    expect(telegram.calls).toBe(0);
    await expectAccess(
      publishing.enqueue(owner.userId, owner.workspaceId, post.id),
      400,
      /неопределённые цели повторно не отправляются/,
    );
  });

  it("parks a stale job only once when two workers recover it concurrently", async () => {
    const owner = await registerOwner("pub-stale-race");
    const post = await draftWithTargets(owner, ["vk"], "Гонка");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "success", externalId: "must-not-send" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await prisma.publishJob.update({
      where: { id: job.id },
      data: {
        status: "processing",
        claimedAt: new Date("2026-10-14T12:00:00.000Z"),
        claimedBy: "dead-worker",
        attemptCount: 1,
      },
    });
    await prisma.post.update({ where: { id: post.id }, data: { status: "publishing" } });
    await prisma.postTarget.updateMany({ where: { postId: post.id }, data: { status: "publishing" } });

    const later = new Date("2026-10-14T12:05:00.000Z");
    const [first, second] = await Promise.all([
      publishing.processDueJobs("worker-race-a", later, owner.workspaceId),
      publishing.processDueJobs("worker-race-b", later, owner.workspaceId),
    ]);
    expect(first).toHaveLength(0);
    expect(second).toHaveLength(0);
    expect(vk.calls).toBe(0);
    expect(await prisma.publishJob.count({ where: { postId: post.id } })).toBe(1);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("requires_manual_check");
    expect((await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } })).status).toBe("requires_manual_check");
  });

  it("does not persist a late adapter result after the processing lease has been recovered", async () => {
    const owner = await registerOwner("pub-late-result");
    const post = await draftWithTargets(owner, ["vk"], "Поздний ответ");
    await approveCurrent(owner, post.id);
    let markStarted!: () => void;
    let finishPublish!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { finishPublish = resolve; });
    const vk: SocialAdapter = {
      platform: "vk",
      async publish() {
        markStarted();
        await gate;
        return { kind: "success", externalId: "late-result" };
      },
    };
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
      leaseHeartbeatMs: 60_000,
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const processing = publishing.processJob(job.id, "worker-late-result");
    await started;
    const claimed = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    const later = new Date((claimed.claimedAt?.getTime() ?? Date.now()) + 120_001);
    await publishing.processDueJobs("worker-recovery", later, owner.workspaceId);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("requires_manual_check");
    finishPublish();
    const result = await processing;
    const stored = await prisma.post.findUniqueOrThrow({ where: { id: post.id }, include: { targets: true } });
    expect(result.skipped).toBe(true);
    expect(stored.targets[0]?.status).toBe("requires_manual_check");
    expect(stored.targets[0]?.externalId).toBeNull();
  });

  it("lets only one concurrent worker publish the same job", async () => {
    const owner = await registerOwner("pub-concurrent-claim");
    const post = await draftWithTargets(owner, ["vk"], "Гонка worker");
    await approveCurrent(owner, post.id);
    const vk = scripted("vk", [{ kind: "success", externalId: "once-only" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const [first, second] = await Promise.all([
      publishing.processJob(job.id, "worker-a"),
      publishing.processJob(job.id, "worker-b"),
    ]);
    expect(vk.calls).toBe(1);
    expect([first.skipped, second.skipped].filter(Boolean)).toHaveLength(1);
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
    expect((await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id } })).externalId).toBe("once-only");
  });

  it("does not let a worker that lost its lease overwrite a recovered manual-check result", async () => {
    const owner = await registerOwner("pub-lost-lease-archive");
    const post = await draftWithTargets(owner, ["vk"], "Потеря аренды");
    await approveCurrent(owner, post.id);
    let markStarted!: () => void;
    let finishPublish!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { finishPublish = resolve; });
    const vk: SocialAdapter = {
      platform: "vk",
      async publish() {
        markStarted();
        await gate;
        return { kind: "success", externalId: "must-not-overwrite" };
      },
    };
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
      leaseHeartbeatMs: 60_000,
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const processing = publishing.processJob(job.id, "worker-lost-lease");
    await started;
    const claimed = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    const later = new Date((claimed.claimedAt?.getTime() ?? Date.now()) + 120_001);
    await publishing.processDueJobs("worker-recovery-lost", later, owner.workspaceId);
    await projects.archive(owner.userId, owner.workspaceId, owner.projectId);
    finishPublish();
    const result = await processing;
    const stored = await prisma.post.findUniqueOrThrow({ where: { id: post.id }, include: { targets: true } });
    expect(result.skipped).toBe(true);
    expect(stored.targets[0]?.status).toBe("requires_manual_check");
    expect(stored.targets[0]?.externalId).toBeNull();
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("requires_manual_check");
  });

  it("renews the processing lease while an external publish is still running", async () => {
    const owner = await registerOwner("pub-lease-heartbeat");
    const post = await draftWithTargets(owner, ["vk"], "Долгая отправка");
    await approveCurrent(owner, post.id);
    let markStarted!: () => void;
    let finishPublish!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const gate = new Promise<void>((resolve) => { finishPublish = resolve; });
    const vk: SocialAdapter = {
      platform: "vk",
      async publish() {
        markStarted();
        await gate;
        return { kind: "success", externalId: "lease-heartbeat-ok" };
      },
    };
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
      leaseHeartbeatMs: 10,
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const processing = publishing.processJob(job.id, "worker-long-publish");
    await started;
    const before = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const after = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(after.claimedAt?.getTime()).toBeGreaterThan(before.claimedAt?.getTime() ?? 0);
    finishPublish();
    const result = await processing;
    expect(result.job?.status).toBe("completed");
  });

  it("stops the next adapter call as soon as the project is archived mid-publish", async () => {
    const owner = await registerOwner("pub-archive-mid");
    const post = await draftWithTargets(owner, ["telegram", "vk"], "Архив на середине");
    await approveCurrent(owner, post.id);
    const telegram = {
      platform: "telegram",
      calls: 0,
      async publish() {
        telegram.calls += 1;
        await projects.archive(owner.userId, owner.workspaceId, owner.projectId);
        return { kind: "success" as const, externalId: "tg-mid" };
      },
    };
    const vk = scripted("vk", [{ kind: "success", externalId: "must-not-send" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram, vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "worker-archive-mid", new Date("2026-10-15T12:00:00.000Z"));
    const stored = await prisma.post.findUniqueOrThrow({ where: { id: post.id }, include: { targets: true } });
    expect(telegram.calls).toBe(1);
    expect(vk.calls).toBe(0);
    expect(stored.targets.find((target) => target.platform === "telegram")?.status).toBe("published");
    expect(stored.targets.find((target) => target.platform === "vk")?.status).toBe("cancelled");
    expect(stored.status).toBe("published");
    expect((await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } })).status).toBe("completed");
  });


  it("stops queued jobs and due schedules when their project is archived", async () => {
    const owner = await registerOwner("pub-archived");
    const post = await draftWithTargets(owner, ["telegram"], "Архивная публикация");
    await approveCurrent(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "must-not-send" }]);
    const queue = createInlineQueue();
    const publishing = createPublishService(prisma, {
      queue,
      adapters: createAdapterRegistry([telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);

    const scheduled = await calendar.createOnDate(owner.userId, owner.workspaceId, owner.projectId, {
      date: "2026-01-01",
      timezone: "Europe/Moscow",
      title: "Архивное расписание",
    });
    await posts.saveDraft(owner.userId, owner.workspaceId, scheduled.id, {
      title: "Архивное расписание",
      body: "Не должно попасть в очередь",
      platforms: ["telegram"],
      mediaIds: [],
    });
    await approveCurrent(owner, scheduled.id);
    await calendar.schedule(owner.userId, owner.workspaceId, scheduled.id, {
      localDateTime: "2026-01-01T12:00",
      timezone: "Europe/Moscow",
    });

    await projects.archive(owner.userId, owner.workspaceId, owner.projectId);
    const processed = await publishing.processJob(job.id, "worker-archived", new Date("2026-10-15T12:00:00.000Z"));
    const storedPost = await prisma.post.findUniqueOrThrow({ where: { id: post.id }, include: { targets: true } });
    const storedJob = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    const due = await publishing.enqueueDueSchedules(new Date("2026-10-15T12:00:00.000Z"), owner.workspaceId);

    expect(telegram.calls).toBe(0);
    expect(storedPost.status).toBe("cancelled");
    expect(storedPost.targets[0]?.status).toBe("cancelled");
    expect(storedJob.status).toBe("failed");
    expect(storedJob.lastError).toMatch(/Проект архивирован/);
    expect(processed.job?.status).toBe("failed");
    expect(due).toHaveLength(0);
    expect(await prisma.publishJob.count({ where: { postId: scheduled.id } })).toBe(0);
  });
});
