import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { manualResendMarker, manualResendPendingMarker } from "@/modules/publishing/manual-resend";
import { setPublishCoordination } from "@/modules/publishing/publish-coordination";
import {
  AUTHORIZE_MANUAL_RESEND_ACTION,
  createPublishService,
} from "@/modules/publishing/publish-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);

function email(label: string) {
  return `p22.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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

async function unknownVk(owner: ReturnType<typeof registerOwner> extends Promise<infer T> ? T : never) {
  const post = await draft(owner, ["vk"]);
  await approve(owner, post.id);
  const vk = scripted("vk", [
    { kind: "unknown", code: "network_unknown", message: "lost" },
    { kind: "success", externalId: "vk-ok" },
  ]);
  const publishing = createPublishService(prisma, {
    queue: createInlineQueue(),
    adapters: createAdapterRegistry([vk]),
  });
  const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
  await publishing.processJob(job.id, "seed");
  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
  const attempt = await prisma.publishAttempt.findFirstOrThrow({
    where: { targetId: target.id, kind: "unknown" },
  });
  return { post, job, target, attempt, vk, publishing };
}

function authorizeBody(targetId: string, attemptId: string) {
  return {
    targetId,
    publishAttemptId: attemptId,
    checkedPlatformAbsence: true,
    acknowledgeDuplicateRisk: true,
  };
}

function pauseBarrier() {
  let release!: () => void;
  const pause = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { pause, release: () => release() };
}

describe("manual resend atomic coordination (P2.2)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  afterEach(() => {
    setPublishCoordination(undefined);
  });

  it("1: authorize holds job lock first, then worker claim waits and sees non-pending job", async () => {
    const owner = await registerOwner("auth-then-claim");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    const barrier = pauseBarrier();
    setPublishCoordination({ pauseAfterPublishJobLock: () => barrier.pause });

    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await new Promise((r) => setTimeout(r, 30));
    const claimPromise = publishing.claim(job.id, "worker-b");
    barrier.release();
    await authPromise;
    const claimed = await claimPromise;
    expect(claimed).toBeNull();
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.lastError).toBe(manualResendPendingMarker(attempt.id));
  });

  it("2: claim holds lock first (pending job), authorize gets 409", async () => {
    const owner = await registerOwner("claim-then-auth");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const barrier = pauseBarrier();
    setPublishCoordination({ pauseAfterPublishJobLock: () => barrier.pause });

    const claimPromise = publishing.claim(job.id, "worker-a");
    await new Promise((r) => setTimeout(r, 30));
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    barrier.release();
    const claimed = await claimPromise;
    expect(claimed?.status).toBe("claimed");
    await expect(authPromise).rejects.toMatchObject({ status: 409 });
    const untouched = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(untouched.status).toBe("requires_manual_check");
    expect(untouched.lastError).not.toMatch(/manual_resend/);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(0);
  });

  it("3: enqueue overlaps authorize — ends with single audit and pending marker", async () => {
    const owner = await registerOwner("enqueue-auth");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    const barrier = pauseBarrier();
    setPublishCoordination({ pauseAfterPublishJobLock: () => barrier.pause });
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await new Promise((r) => setTimeout(r, 20));
    const enqueuePromise = publishing.enqueue(owner.userId, owner.workspaceId, target.postId);
    barrier.release();
    await Promise.allSettled([authPromise, enqueuePromise]);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(1);
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect([manualResendPendingMarker(attempt.id), manualResendMarker(attempt.id)]).toContain(row.lastError);
    const jobRow = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(jobRow.status).not.toBe("processing");
  });

  it("4: pending job — claim holds lock before authorize → 409 without audit", async () => {
    const owner = await registerOwner("eq-claim-auth");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const barrier = pauseBarrier();
    setPublishCoordination({ pauseAfterPublishJobLock: () => barrier.pause });
    const claimPromise = publishing.claim(job.id, "w");
    await new Promise((r) => setTimeout(r, 25));
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    barrier.release();
    expect((await claimPromise)?.status).toBe("claimed");
    await expect(authPromise).rejects.toMatchObject({ status: 409 });
    expect(vk.calls).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(0);
  });

  it("5: authorize → enqueue → claim → only queued manual target sends", async () => {
    const owner = await registerOwner("auth-enq-claim");
    const post = await draft(owner, ["vk", "telegram"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "n", message: "u" },
      { kind: "success", externalId: "vk2" },
    ]);
    const telegram = scripted("telegram", [{ kind: "temporary_failure", code: "rate", message: "slow" }]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk, telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "mix");
    const vkTarget = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
    const attempt = await prisma.publishAttempt.findFirstOrThrow({ where: { targetId: vkTarget.id, kind: "unknown" } });
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(vkTarget.id, attempt.id));
    expect(vk.calls).toBe(1);
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    expect(vk.calls).toBe(2);
    expect(telegram.calls).toBe(1);
    const tgRow = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "telegram" } });
    expect(tgRow.status).not.toBe("published");
  });

  it("6: two parallel claims — exactly one succeeds", async () => {
    const owner = await registerOwner("two-claim");
    const { job, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const results = await Promise.all([
      publishing.claim(job.id, "w1"),
      publishing.claim(job.id, "w2"),
    ]);
    expect(results.filter((row) => row !== null)).toHaveLength(1);
    const jobRow = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(jobRow.status).toBe("claimed");
  });

  it("7: two parallel authorize — single audit", async () => {
    const owner = await registerOwner("two-auth");
    const { target, attempt, publishing } = await unknownVk(owner);
    const body = authorizeBody(target.id, attempt.id);
    const settled = await Promise.allSettled([
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, body),
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, body),
    ]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(1);
  });

  it("8: authorize overlaps processJob on pending job — no adapter bump without enqueue promote", async () => {
    const owner = await registerOwner("auth-process");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const barrier = pauseBarrier();
    setPublishCoordination({ pauseAfterPublishJobLock: () => barrier.pause });
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await new Promise((r) => setTimeout(r, 25));
    const processPromise = publishing.processJob(job.id, "inline");
    barrier.release();
    await Promise.allSettled([authPromise, processPromise]);
    expect(vk.calls).toBe(1);
  });

  it("9–10: audit failure rolls back target marker and leaves job unchanged", async () => {
    const owner = await registerOwner("audit-fail");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    const beforeJob = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    setPublishCoordination({ failAuthorizeAuditLog: true });
    await expect(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id)),
    ).rejects.toThrow(/сбой записи аудита/);
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.status).toBe("requires_manual_check");
    expect(row.lastError ?? "").not.toMatch(/manual_resend/);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(0);
    const afterJob = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(afterJob.status).toBe(beforeJob.status);
    expect(afterJob.attemptCount).toBe(beforeJob.attemptCount);
  });

  it("11: pending authorize without enqueue — worker claim/process does not call adapter", async () => {
    const owner = await registerOwner("no-send-pending");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const claimed = await publishing.claim(job.id, "rogue");
    expect(claimed).not.toBeNull();
    await publishing.processJob(job.id, "rogue");
    expect(vk.calls).toBe(1);
  });

  it("12: authorize refused after claim — target unchanged", async () => {
    const owner = await registerOwner("auth-refused");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({
      where: { id: job.id },
      data: { status: "claimed", claimedAt: new Date(), claimedBy: "x" },
    });
    await expect(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id)),
    ).rejects.toMatchObject({ status: 409 });
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.status).toBe("requires_manual_check");
    expect(row.lastError ?? "").not.toMatch(/manual_resend/);
  });

  it("13: authorize without enqueue does not invoke adapter", async () => {
    const owner = await registerOwner("no-adapter");
    const { target, attempt, vk, publishing } = await unknownVk(owner);
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    expect(vk.calls).toBe(1);
  });

  it("14: authorize + enqueue sends only authorized target", async () => {
    const owner = await registerOwner("only-one");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    const enqueued = await publishing.enqueue(owner.userId, owner.workspaceId, target.postId);
    expect(enqueued.status).toBe("pending");
    const rowBefore = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(rowBefore.lastError).toBe(manualResendMarker(attempt.id));
    await publishing.processJob(job.id, "final");
    expect(vk.calls).toBe(2);
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.status).toBe("published");
  });
});