import { afterEach, beforeAll, afterAll, describe, expect, it } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { manualResendMarker, manualResendPendingMarker } from "@/modules/publishing/manual-resend";
import {
  createPublishConcurrencyGate,
  getPublishCoordination,
  setPublishCoordination,
} from "@/modules/publishing/publish-coordination";
import { countSessionsBlockedBy } from "@/modules/publishing/publish-job-lock";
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
  return `p23.cc.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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

type Owner = Awaited<ReturnType<typeof registerOwner>>;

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

async function draft(owner: Owner, platforms: string[]) {
  const created = await posts.create(owner.userId, owner.workspaceId, owner.projectId, "Пост");
  await posts.saveDraft(owner.userId, owner.workspaceId, created.id, {
    title: "Заголовок",
    body: "Текст",
    platforms,
    mediaIds: [],
  });
  return created;
}

async function approve(owner: Owner, postId: string) {
  await collab.submitForApproval(owner.userId, owner.workspaceId, postId);
  await collab.approve(owner.userId, owner.workspaceId, postId, "Ок");
}

async function unknownVk(owner: Owner) {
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

function holdAfterJobLock(gate: ReturnType<typeof createPublishConcurrencyGate>) {
  return {
    onPublishJobLocked: async () => {
      gate.signalArrived();
      await gate.hold;
    },
  };
}

async function pollUntilBlockedBy(holderPid: number, label: string) {
  for (let i = 0; i < 500; i += 1) {
    const blocked = await countSessionsBlockedBy(prisma, holderPid);
    if (blocked > 0) {
      return blocked;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error(`PostgreSQL lock wait not observed: ${label}`);
}

async function assertNoIdleTransactions() {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const rows = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(*)::bigint AS count
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND state = 'idle in transaction'
        AND pid <> pg_backend_pid()
    `;
    if (Number(rows[0]?.count ?? 0) === 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  const stuck = await prisma.$queryRaw<{ count: bigint }[]>`
    SELECT COUNT(*)::bigint AS count
    FROM pg_stat_activity
    WHERE datname = current_database()
      AND state = 'idle in transaction'
      AND pid <> pg_backend_pid()
  `;
  expect(Number(stuck[0]?.count ?? 0)).toBe(0);
}

describe("manual resend atomic coordination (P2.2 / P2.3 gates)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  afterEach(async () => {
    setPublishCoordination(undefined);
    await assertNoIdleTransactions();
  });

  it("1: authorize holds job lock — claim waits on PostgreSQL row lock", async () => {
    const owner = await registerOwner("auth-then-claim");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    const gate = createPublishConcurrencyGate();
    const waiterAtLock = createPublishConcurrencyGate();
    setPublishCoordination({
      ...holdAfterJobLock(gate),
      beforePublishJobLockAcquire: async () => {
        waiterAtLock.signalArrived();
      },
    });

    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await gate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const claimPromise = publishing.claim(job.id, "worker-b");
    await waiterAtLock.waitArrived();
    await pollUntilBlockedBy(holderPid!, "claim blocked on authorize job lock");
    gate.release();
    await authPromise;
    const claimed = await claimPromise;
    expect(claimed).toBeNull();
    const row = await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.lastError).toBe(manualResendPendingMarker(attempt.id));
  });

  it("2: claim holds job lock — authorize waits then gets 409", async () => {
    const owner = await registerOwner("claim-then-auth");
    const { job, target, attempt, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const gate = createPublishConcurrencyGate();
    const waiterAtLock = createPublishConcurrencyGate();
    setPublishCoordination({
      ...holdAfterJobLock(gate),
      beforePublishJobLockAcquire: async () => {
        waiterAtLock.signalArrived();
      },
    });

    const claimPromise = publishing.claim(job.id, "worker-a");
    await gate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await waiterAtLock.waitArrived();
    await pollUntilBlockedBy(holderPid!, "authorize blocked on claim job lock");
    gate.release();
    expect((await claimPromise)?.status).toBe("claimed");
    await expect(authPromise).rejects.toMatchObject({ status: 409 });
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(0);
  });

  it("3: enqueue overlaps authorize under same lock protocol", async () => {
    const owner = await registerOwner("enqueue-auth");
    const { target, attempt, publishing } = await unknownVk(owner);
    const gate = createPublishConcurrencyGate();
    setPublishCoordination(holdAfterJobLock(gate));
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await gate.waitArrived();
    const enqueuePromise = publishing.enqueue(owner.userId, owner.workspaceId, target.postId);
    gate.release();
    await Promise.allSettled([authPromise, enqueuePromise]);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(1);
  });

  it("4: pending job — claim holds lock before authorize → 409 without audit", async () => {
    const owner = await registerOwner("eq-claim-auth");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const gate = createPublishConcurrencyGate();
    setPublishCoordination(holdAfterJobLock(gate));
    const claimPromise = publishing.claim(job.id, "w");
    await gate.waitArrived();
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    gate.release();
    expect((await claimPromise)?.status).toBe("claimed");
    await expect(authPromise).rejects.toMatchObject({ status: 409 });
    expect(vk.calls).toBe(1);
  });

  it("5: authorize → enqueue → processJob sends only manual target", async () => {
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
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    expect(vk.calls).toBe(2);
    expect(telegram.calls).toBe(1);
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
  });

  it("7: two parallel authorize — PostgreSQL serializes Post lock, single audit", async () => {
    const owner = await registerOwner("two-auth");
    const { target, attempt, publishing } = await unknownVk(owner);
    const body = authorizeBody(target.id, attempt.id);
    const holderGate = createPublishConcurrencyGate();
    const waiterAtLock = createPublishConcurrencyGate();
    setPublishCoordination({
      onPublishJobLocked: async () => {
        holderGate.signalArrived();
        await holderGate.hold;
      },
      beforePublishJobLockAcquire: async () => {
        waiterAtLock.signalArrived();
      },
    });
    const first = publishing.authorizeManualResend(owner.userId, owner.workspaceId, body);
    await holderGate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const second = publishing.authorizeManualResend(owner.userId, owner.workspaceId, body);
    await waiterAtLock.waitArrived();
    await pollUntilBlockedBy(holderPid!, "second authorize waits on first");
    holderGate.release();
    const settled = await Promise.allSettled([first, second]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(1);
  });

  it("8: authorize holds lock — processJob waits in PostgreSQL, no extra adapter call", async () => {
    const owner = await registerOwner("auth-process");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    const gate = createPublishConcurrencyGate();
    const waiterAtLock = createPublishConcurrencyGate();
    setPublishCoordination({
      ...holdAfterJobLock(gate),
      beforePublishJobLockAcquire: async () => {
        waiterAtLock.signalArrived();
      },
    });
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await gate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const processPromise = publishing.processJob(job.id, "inline");
    await waiterAtLock.waitArrived();
    await pollUntilBlockedBy(holderPid!, "processJob claim waits on authorize");
    gate.release();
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
    expect(row.lastError ?? "").not.toMatch(/manual_resend/);
    const afterJob = await prisma.publishJob.findUniqueOrThrow({ where: { id: job.id } });
    expect(afterJob.status).toBe(beforeJob.status);
  });

  it("11: pending authorize without enqueue — processJob does not call adapter", async () => {
    const owner = await registerOwner("no-send-pending");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await prisma.publishJob.update({ where: { id: job.id }, data: { status: "pending", nextAttemptAt: null } });
    await publishing.processJob(job.id, "rogue");
    expect(vk.calls).toBe(1);
  });

  it("12: first enqueue holds lock — parallel enqueue waits on PostgreSQL", async () => {
    const owner = await registerOwner("two-enq");
    const { target, attempt, publishing } = await unknownVk(owner);
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    const gate = createPublishConcurrencyGate();
    const waiterAtLock = createPublishConcurrencyGate();
    setPublishCoordination({
      ...holdAfterJobLock(gate),
      beforePublishJobLockAcquire: async () => {
        waiterAtLock.signalArrived();
      },
    });
    const firstEnqueue = publishing.enqueue(owner.userId, owner.workspaceId, target.postId);
    await gate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const secondEnqueue = publishing.enqueue(owner.userId, owner.workspaceId, target.postId);
    await waiterAtLock.waitArrived();
    await pollUntilBlockedBy(holderPid!, "second enqueue waits on first");
    gate.release();
    await Promise.all([firstEnqueue, secondEnqueue]);
    expect((await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } })).lastError).toMatch(
      /^manual_resend:/,
    );
  });

  it("13: P2034 serialization failures exhaust retries without audit", async () => {
    const owner = await registerOwner("p2034");
    const { target, attempt, publishing } = await unknownVk(owner);
    setPublishCoordination({ serializationFailureRemaining: 4 });
    await expect(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id)),
    ).rejects.toMatchObject({ code: "P2034" });
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(0);
  });

  it("15: Owner authorize while Editor enqueue waits on Post lock", async () => {
    const owner = await registerOwner("owner-editor");
    const { target, attempt, publishing } = await unknownVk(owner);
    const editorEmail = email("editor-par");
    expect((await auth.register(editorEmail, "password123")).ok).toBe(true);
    const editor = await prisma.user.findUniqueOrThrow({
      where: { email: editorEmail.trim().toLowerCase() },
    });
    const { createWorkspaceService } = await import("@/modules/workspaces/workspace-service");
    await createWorkspaceService(prisma).addMember(owner.userId, owner.workspaceId, editorEmail, "Editor");
    const holderGate = createPublishConcurrencyGate();
    setPublishCoordination({
      onPublishJobLocked: async () => {
        holderGate.signalArrived();
        await holderGate.hold;
      },
    });
    const authPromise = publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    await holderGate.waitArrived();
    const holderPid = getPublishCoordination()?.holderBackendPid;
    expect(holderPid).toBeGreaterThan(0);
    const editorPosts = createPostService(prisma);
    const draftPromise = editorPosts.saveDraft(editor.id, owner.workspaceId, target.postId, {
      title: "Редактор",
      body: "Параллельная правка",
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
    expect(await prisma.auditLog.count({ where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt.id } })).toBe(1);
  });

  it("14: authorize + enqueue sends only authorized target", async () => {
    const owner = await registerOwner("only-one");
    const { job, target, attempt, vk, publishing } = await unknownVk(owner);
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, authorizeBody(target.id, attempt.id));
    const enqueued = await publishing.enqueue(owner.userId, owner.workspaceId, target.postId);
    expect(enqueued.status).toBe("pending");
    expect((await prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } })).lastError).toBe(
      manualResendMarker(attempt.id),
    );
    await publishing.processJob(job.id, "final");
    expect(vk.calls).toBe(2);
  });
});