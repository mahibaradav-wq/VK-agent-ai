import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { selectTargetsForEnqueue } from "@/modules/publishing/manual-resend";
import { createPublishService } from "@/modules/publishing/publish-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);

function email(label: string) {
  return `p21.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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
    body: "Текст",
    platforms,
    mediaIds: [],
  });
  return created;
}

async function approve(owner: { userId: string; workspaceId: string }, postId: string) {
  await collab.submitForApproval(owner.userId, owner.workspaceId, postId);
  await collab.approve(owner.userId, owner.workspaceId, postId, "Ок");
}

async function unknownAttempt(postId: string, platform: string) {
  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId, platform } });
  const attempt = await prisma.publishAttempt.findFirst({
    where: { targetId: target.id, kind: "unknown" },
    orderBy: { finishedAt: "desc" },
  });
  return { target, attempt };
}

describe("manual resend isolation & concurrency (P2.1)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("1–2: VK unknown + TG temporary_failure — authorize VK retries only VK", async () => {
    const owner = await registerOwner("vk-unk-tg-temp");
    const post = await draft(owner, ["vk", "telegram"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "network_unknown", message: "lost" },
      { kind: "success", externalId: "vk2" },
    ]);
    const telegram = scripted("telegram", [
      { kind: "temporary_failure", code: "rate", message: "slow" },
      { kind: "success", externalId: "tg-never" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "mix-1");
    expect(vk.calls).toBe(1);
    expect(telegram.calls).toBe(1);
    const vkRow = await unknownAttempt(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: vkRow.target.id,
      publishAttemptId: vkRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "mix-2");
    expect(vk.calls).toBe(2);
    expect(telegram.calls).toBe(1);
  });

  it("2 reverse: Telegram unknown + VK temporary_failure — authorize TG only", async () => {
    const owner = await registerOwner("tg-unk-vk-temp");
    const post = await draft(owner, ["vk", "telegram"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "temporary_failure", code: "rate", message: "slow" },
      { kind: "success", externalId: "vk-never" },
    ]);
    const telegram = scripted("telegram", [
      { kind: "unknown", code: "network_unknown", message: "lost" },
      { kind: "success", externalId: "tg2" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "rev-1");
    const tg = await unknownAttempt(post.id, "telegram");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: tg.target.id,
      publishAttemptId: tg.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "rev-2");
    expect(telegram.calls).toBe(2);
    expect(vk.calls).toBe(1);
  });

  it("3: maxAttempts exhausted on temporary_failure without manual resend bypass", async () => {
    const owner = await registerOwner("max-att");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "temporary_failure", code: "rate", message: "slow" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await prisma.publishJob.update({ where: { id: job.id }, data: { maxAttempts: 1 } });
    await publishing.processJob(job.id, "max-1");
    expect(telegram.calls).toBe(1);
    const stored = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(stored.status).toBe("failed");
    expect(stored.nextAttemptAt).toBeNull();
  });

  it("4–6: published target never called on manual resend enqueue", async () => {
    const owner = await registerOwner("pub-safe");
    const post = await draft(owner, ["telegram", "vk"]);
    await approve(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "tg1" }]);
    const vk = scripted("vk", [
      { kind: "unknown", code: "network_unknown", message: "lost" },
      { kind: "success", externalId: "vk2" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram, vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "pub-1");
    expect(telegram.calls).toBe(1);
    const vkRow = await unknownAttempt(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: vkRow.target.id,
      publishAttemptId: vkRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "pub-2");
    expect(telegram.calls).toBe(1);
    expect(vk.calls).toBe(2);
  });

  it("7–8: manual resend does not reset attemptCount or bypass TG backoff job state for other targets", async () => {
    const owner = await registerOwner("backoff");
    const post = await draft(owner, ["vk", "telegram"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "n", message: "u" },
      { kind: "success", externalId: "v" },
    ]);
    const telegram = scripted("telegram", [{ kind: "temporary_failure", code: "rate", message: "slow" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "bo-1");
    const before = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    const vkRow = await unknownAttempt(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: vkRow.target.id,
      publishAttemptId: vkRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    const mid = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(mid.attemptCount).toBeGreaterThanOrEqual(before.attemptCount);
    await publishing.processJob(job.id, "bo-2");
    expect(vk.calls).toBe(2);
    expect(telegram.calls).toBe(1);
  });

  it("9: two separately authorized targets both process on enqueue", async () => {
    const owner = await registerOwner("two-auth");
    const post = await draft(owner, ["vk", "telegram"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "n", message: "u" },
      { kind: "success", externalId: "v" },
    ]);
    const telegram = scripted("telegram", [
      { kind: "unknown", code: "n", message: "u" },
      { kind: "success", externalId: "t" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "two-1");
    const vkRow = await unknownAttempt(post.id, "vk");
    const tgRow = await unknownAttempt(post.id, "telegram");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: vkRow.target.id,
      publishAttemptId: vkRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: tgRow.target.id,
      publishAttemptId: tgRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    const selected = selectTargetsForEnqueue(
      await prisma.postTarget.findMany({ where: { postId: post.id } }),
    );
    expect(selected).toHaveLength(2);
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "two-2");
    expect(vk.calls).toBe(2);
    expect(telegram.calls).toBe(2);
  });

  it("10–12: authorize conflicts with claimed processing job", async () => {
    const owner = await registerOwner("claim-race");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "u" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "c-1");
    const vkRow = await unknownAttempt(post.id, "vk");
    await prisma.publishJob.update({
      where: { id: job.id },
      data: { status: "claimed", claimedAt: new Date(), claimedBy: "worker-x" },
    });
    await expect(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: vkRow.target.id,
        publishAttemptId: vkRow.attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
    const target = await prisma.postTarget.findUniqueOrThrow({ where: { id: vkRow.target.id } });
    expect(target.status).toBe("requires_manual_check");
  });

  it("13: authorize alone does not increment adapter calls", async () => {
    const owner = await registerOwner("no-auto");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [{ kind: "unknown", code: "n", message: "u" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "na-1");
    const vkRow = await unknownAttempt(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: vkRow.target.id,
      publishAttemptId: vkRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    expect(vk.calls).toBe(1);
    const jobRow = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(jobRow.status).not.toBe("pending");
  });

  it("14: parallel authorize — single audit", async () => {
    const owner = await registerOwner("par-auth");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "u" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "pa-1");
    const vkRow = await unknownAttempt(post.id, "vk");
    const body = {
      targetId: vkRow.target.id,
      publishAttemptId: vkRow.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    };
    const results = await Promise.allSettled([
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, body),
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, body),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("15: platform mismatch on attempt rejected", async () => {
    const owner = await registerOwner("plat-mis");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "u" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "pm-1");
    const vkRow = await unknownAttempt(post.id, "vk");
    await prisma.publishAttempt.update({
      where: { id: vkRow.attempt!.id },
      data: { platform: "telegram" },
    });
    await expect(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: vkRow.target.id,
        publishAttemptId: vkRow.attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("17: stale publishAttemptId rejected", async () => {
    const owner = await registerOwner("stale");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "u" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "st-1");
    const first = await prisma.publishAttempt.findFirstOrThrow({ where: { jobId: job.id, kind: "unknown" } });
    await prisma.publishAttempt.create({
      data: {
        jobId: job.id,
        targetId: first.targetId,
        platform: "vk",
        kind: "unknown",
        attemptNumber: first.attemptNumber + 1,
        finishedAt: new Date(),
      },
    });
    const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
    await expect(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: first.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("20: vk manual photo and telegram partial stay blocked", async () => {
    const owner = await registerOwner("blocked");
    const postVk = await draft(owner, ["vk"]);
    await approve(owner, postVk.id);
    const pub = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("vk", [{ kind: "unknown", code: "vk_manual_photo", message: "manual" }]),
      ]),
    });
    const jobVk = await pub.enqueue(owner.userId, owner.workspaceId, postVk.id);
    await pub.processJob(jobVk.id, "blk-vk");
    const vkA = await unknownAttempt(postVk.id, "vk");
    await expect(
      pub.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: vkA.target.id,
        publishAttemptId: vkA.attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
    ).rejects.toBeInstanceOf(AccessError);

    const postTg = await draft(owner, ["telegram"]);
    await approve(owner, postTg.id);
    const pubTg = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("telegram", [{ kind: "unknown", code: "telegram_partial", message: "partial" }]),
      ]),
    });
    const jobTg = await pubTg.enqueue(owner.userId, owner.workspaceId, postTg.id);
    await pubTg.processJob(jobTg.id, "blk-tg");
    const tgA = await unknownAttempt(postTg.id, "telegram");
    expect(tgA.attempt?.errorCode).toBe("telegram_partial");
    await expect(
      pubTg.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: tgA.target.id,
        publishAttemptId: tgA.attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
    ).rejects.toBeInstanceOf(AccessError);
  });
});