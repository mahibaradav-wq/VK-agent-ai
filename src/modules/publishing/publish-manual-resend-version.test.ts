import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { MANUAL_RESEND_VERSION_MISMATCH } from "@/modules/publishing/manual-resend";
import {
  createPublishConcurrencyGate,
  getPublishCoordination,
  setPublishCoordination,
} from "@/modules/publishing/publish-coordination";
import { countSessionsBlockedBy } from "@/modules/publishing/publish-job-lock";
import { createPublishService } from "@/modules/publishing/publish-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);

function email(label: string) {
  return `p23.ver.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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
    body: "Текст v1",
    platforms,
    mediaIds: [],
  });
  return created;
}

async function approve(owner: { userId: string; workspaceId: string }, postId: string) {
  await collab.submitForApproval(owner.userId, owner.workspaceId, postId);
  await collab.approve(owner.userId, owner.workspaceId, postId, "Ок");
}

async function unknownScenario(owner: Awaited<ReturnType<typeof registerOwner>>) {
  const post = await draft(owner, ["vk"]);
  await approve(owner, post.id);
  const vk = scripted("vk", [
    { kind: "unknown", code: "network_unknown", message: "lost" },
    { kind: "success", externalId: "vk2" },
  ]);
  const publishing = createPublishService(prisma, {
    queue: createInlineQueue(),
    adapters: createAdapterRegistry([vk]),
  });
  const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
  const versionAtUnknown = await prisma.postVersion.findFirstOrThrow({
    where: { postId: post.id, supersededAt: null },
  });
  await publishing.processJob(job.id, "v1");
  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
  const attempt = await prisma.publishAttempt.findFirstOrThrow({
    where: { targetId: target.id, kind: "unknown" },
  });
  return { post, job, target, attempt, vk, publishing, versionAtUnknown, owner };
}

function authorizeBody(targetId: string, attemptId: string) {
  return {
    targetId,
    publishAttemptId: attemptId,
    checkedPlatformAbsence: true,
    acknowledgeDuplicateRisk: true,
  };
}

describe("manual resend version integrity (P2.3)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  afterEach(() => {
    setPublishCoordination(undefined);
  });

  it("blocks authorize when version changed before authorize", async () => {
    const owner = await registerOwner("before-auth");
    const ctx = await unknownScenario(owner);
    await posts.saveDraft(owner.userId, owner.workspaceId, ctx.post.id, {
      title: "Новый заголовок",
      body: "Текст v2 изменён",
      platforms: ["vk"],
      mediaIds: [],
    });
    await expect(
      ctx.publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(ctx.target.id, ctx.attempt.id)),
    ).rejects.toMatchObject({ status: 409, message: MANUAL_RESEND_VERSION_MISMATCH });
    expect(await prisma.auditLog.count({ where: { entityId: ctx.attempt.id, action: "AUTHORIZE_MANUAL_RESEND" } })).toBe(0);
  });

  it("blocks enqueue when version changed after authorize", async () => {
    const owner = await registerOwner("after-auth");
    const ctx = await unknownScenario(owner);
    await ctx.publishing.authorizeManualResend(
      owner.userId,
      owner.workspaceId,
      authorizeBody(ctx.target.id, ctx.attempt.id),
    );
    await posts.saveDraft(owner.userId, owner.workspaceId, ctx.post.id, {
      title: "Новый заголовок",
      body: "Текст v2 после разрешения",
      platforms: ["vk"],
      mediaIds: [],
    });
    await expect(ctx.publishing.enqueue(owner.userId, owner.workspaceId, ctx.post.id)).rejects.toMatchObject({
      status: 409,
      message: MANUAL_RESEND_VERSION_MISMATCH,
    });
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: ctx.target.id } });
    expect(row.lastError).toMatch(/^manual_resend_pending:/);
    expect(ctx.vk.calls).toBe(1);
  });

  it("does not create orphan job for new version on stale enqueue", async () => {
    const owner = await registerOwner("orphan-job");
    const ctx = await unknownScenario(owner);
    await ctx.publishing.authorizeManualResend(
      owner.userId,
      owner.workspaceId,
      authorizeBody(ctx.target.id, ctx.attempt.id),
    );
    await posts.saveDraft(owner.userId, owner.workspaceId, ctx.post.id, {
      title: "Другой текст",
      body: "Совсем другой v2",
      platforms: ["vk"],
      mediaIds: [],
    });
    await expect(ctx.publishing.enqueue(owner.userId, owner.workspaceId, ctx.post.id)).rejects.toBeInstanceOf(AccessError);
    const jobs = await prisma.publishJob.findMany({ where: { postId: ctx.post.id } });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.postVersionId).toBe(ctx.versionAtUnknown.id);
    expect(jobs[0]!.status).not.toBe("pending");
  });

  it("resend succeeds when version unchanged", async () => {
    const owner = await registerOwner("unchanged");
    const ctx = await unknownScenario(owner);
    await ctx.publishing.authorizeManualResend(
      owner.userId,
      owner.workspaceId,
      authorizeBody(ctx.target.id, ctx.attempt.id),
    );
    await ctx.publishing.enqueue(owner.userId, owner.workspaceId, ctx.post.id);
    await ctx.publishing.processJob(ctx.job.id, "again");
    expect(ctx.vk.calls).toBe(2);
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: ctx.target.id } });
    expect(row.status).toBe("published");
  });

  it("Post row lock prevents version change until authorize commits", async () => {
    const owner = await registerOwner("tx-race");
    const ctx = await unknownScenario(owner);
    const gate = createPublishConcurrencyGate();
    setPublishCoordination({
      onPublishJobLocked: async () => {
        gate.signalArrived();
        await gate.hold;
      },
    });
    const authPromise = ctx.publishing.authorizeManualResend(
      owner.userId,
      owner.workspaceId,
      authorizeBody(ctx.target.id, ctx.attempt.id),
    );
    await gate.waitArrived();
    const draftPromise = posts.saveDraft(owner.userId, owner.workspaceId, ctx.post.id, {
      title: "Гонка",
      body: "Версия во время удержания lock",
      platforms: ["vk"],
      mediaIds: [],
    });
    gate.release();
    await authPromise;
    await draftPromise;
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: ctx.target.id } });
    expect(row.lastError).toMatch(/^manual_resend_pending:/);
    const version = await prisma.postVersion.findFirstOrThrow({
      where: { postId: ctx.post.id, supersededAt: null },
    });
    expect(version.body).toContain("Версия во время удержания lock");
    await expect(ctx.publishing.enqueue(owner.userId, owner.workspaceId, ctx.post.id)).rejects.toMatchObject({
      message: MANUAL_RESEND_VERSION_MISMATCH,
    });
  });

  it("saveDraft blocks on Post row lock while authorize transaction holds it", async () => {
    const owner = await registerOwner("draft-blocks");
    const ctx = await unknownScenario(owner);
    const holderGate = createPublishConcurrencyGate();
    setPublishCoordination({
      onPublishJobLocked: async () => {
        holderGate.signalArrived();
        await holderGate.hold;
      },
    });
    const authPromise = ctx.publishing.authorizeManualResend(
      owner.userId,
      owner.workspaceId,
      authorizeBody(ctx.target.id, ctx.attempt.id),
    );
    await holderGate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const draftPromise = posts.saveDraft(owner.userId, owner.workspaceId, ctx.post.id, {
      title: "Параллельно",
      body: "Редактирование во время authorize",
      platforms: ["vk"],
      mediaIds: [],
    });
    let blocked = 0;
    for (let i = 0; i < 500; i += 1) {
      blocked = await countSessionsBlockedBy(prisma, holderPid!);
      if (blocked > 0) {
        break;
      }
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    expect(blocked).toBeGreaterThan(0);
    holderGate.release();
    await authPromise;
    await draftPromise;
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: ctx.target.id } });
    expect(row.lastError).toMatch(/^manual_resend_pending:/);
  });
});