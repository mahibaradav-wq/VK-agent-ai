import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import {
  manualResendMarker,
  manualResendPendingMarker,
  postManualResendNeedsEnqueue,
} from "@/modules/publishing/manual-resend";
import {
  AUTHORIZE_MANUAL_RESEND_ACTION,
  createPublishService,
} from "@/modules/publishing/publish-service";
import { createWorkspaceService } from "@/modules/workspaces/workspace-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue, type QueueDriver } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";

const auth = createAuthService(prisma, "http://localhost:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);
const workspaces = createWorkspaceService(prisma);

function email(label: string) {
  return `resend.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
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
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { address, userId: user.id, workspaceId, projectId: project.id };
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

async function draft(
  owner: { userId: string; workspaceId: string; projectId: string },
  platforms: string[],
) {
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

async function unknownAttemptForPlatform(postId: string, platform: string) {
  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId, platform } });
  const attempt = await prisma.publishAttempt.findFirst({
    where: { targetId: target.id, kind: "unknown" },
    orderBy: { finishedAt: "desc" },
  });
  return { target, attempt };
}

describe("authorizeManualResend (P2)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("VK unknown → authorize → enqueue retries only VK", async () => {
    const owner = await registerOwner("vk-only");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const vk = scripted("vk", [
      { kind: "unknown", code: "network_unknown", message: "lost" },
      { kind: "success", externalId: "vk-2" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    expect(vk.calls).toBe(1);
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w2");
    expect(vk.calls).toBe(2);
    const stored = await prisma.post.findUniqueOrThrow({
      where: { id: post.id },
      include: { targets: true },
    });
    expect(stored.status).toBe("published");
    expect(stored.targets[0]?.status).toBe("published");
  });

  it("Telegram unknown → authorize → only Telegram retries", async () => {
    const owner = await registerOwner("tg-only");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const telegram = scripted("telegram", [
      { kind: "unknown", code: "network_unknown", message: "lost" },
      { kind: "success", externalId: "tg-2" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "tg");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "telegram");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "tg2");
    expect(telegram.calls).toBe(2);
  });

  it("rejects without explicit acknowledgements", async () => {
    const owner = await registerOwner("no-ack");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("telegram", [{ kind: "unknown", code: "x", message: "y" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "telegram");
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt!.id,
        checkedPlatformAbsence: false,
        acknowledgeDuplicateRisk: true,
      }),
      400,
      /подтвердить/,
    );
  });

  it("Editor cannot authorize (403)", async () => {
    const owner = await registerOwner("ed-owner");
    const editor = await registerOwner("ed-editor");
    await workspaces.addMember(owner.userId, owner.workspaceId, editor.address, "Editor");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await expectAccess(
      publishing.authorizeManualResend(editor.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      403,
      /Owner и Admin/,
    );
  });

  it("wrong workspace → 403", async () => {
    const owner = await registerOwner("ws-a");
    const other = await registerOwner("ws-b");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await expectAccess(
      publishing.authorizeManualResend(other.userId, other.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      403,
      /другому рабочему пространству/,
    );
  });

  it("archived project → refusal", async () => {
    const owner = await registerOwner("archived");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("telegram", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    await projects.archive(owner.userId, owner.workspaceId, owner.projectId);
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "telegram");
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      409,
      /Архивный проект/,
    );
  });

  it("published target → 409", async () => {
    const owner = await registerOwner("pub-target");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("telegram", [{ kind: "success", externalId: "1" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "telegram" } });
    const attempt = await prisma.publishAttempt.findFirstOrThrow({ where: { jobId: job.id } });
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      409,
      /завершена/,
    );
  });

  it("duplicate authorization for same attempt → conflict", async () => {
    const owner = await registerOwner("dup-auth");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    const input = {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    };
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, input);
    await expectAccess(publishing.authorizeManualResend(owner.userId, owner.workspaceId, input), 409, /уже разрешён/);
  });

  it("parallel authorize → only one succeeds", async () => {
    const owner = await registerOwner("parallel");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "w");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    const input = {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    };
    const results = await Promise.allSettled([
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, input),
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, input),
    ]);
    const ok = results.filter((item) => item.status === "fulfilled");
    const failed = results.filter((item) => item.status === "rejected");
    expect(ok.length).toBe(1);
    expect(failed.length).toBe(1);
    const audits = await prisma.auditLog.count({
      where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt!.id },
    });
    expect(audits).toBe(1);
  });

  it("Telegram published + VK unknown → only VK authorized and retried", async () => {
    const owner = await registerOwner("mixed");
    const post = await draft(owner, ["telegram", "vk"]);
    await approve(owner, post.id);
    const telegram = scripted("telegram", [{ kind: "success", externalId: "tg-ok" }]);
    const vk = scripted("vk", [
      { kind: "unknown", code: "network_unknown", message: "lost" },
      { kind: "success", externalId: "vk-ok" },
    ]);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([telegram, vk]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "mix");
    expect(telegram.calls).toBe(1);
    expect(vk.calls).toBe(1);
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "mix2");
    expect(telegram.calls).toBe(1);
    expect(vk.calls).toBe(2);
  });

  it("two unknown targets — authorizing one does not unlock the other", async () => {
    const owner = await registerOwner("two-unknown");
    const post = await draft(owner, ["telegram", "vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("telegram", [{ kind: "unknown", code: "n", message: "m" }]),
        scripted("vk", [{ kind: "unknown", code: "n", message: "m" }]),
      ]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "two");
    const tg = await unknownAttemptForPlatform(post.id, "telegram");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: tg.target.id,
      publishAttemptId: tg.attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    const vkRow = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
    expect(vkRow.status).toBe("requires_manual_check");
    const tgRow = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "telegram" } });
    expect(tgRow.status).toBe("requires_manual_check");
    expect(tgRow.lastError).toMatch(/^manual_resend_pending:/);
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: tg.target.id,
        publishAttemptId: tg.attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      409,
      /уже разрешён/,
    );
  });

  it("telegram_partial attempt cannot be authorized", async () => {
    const owner = await registerOwner("tg-partial");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("telegram", [{ kind: "unknown", code: "telegram_partial", message: "partial" }]),
      ]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "partial");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "telegram");
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      400,
      /недоступен/,
    );
  });

  it("vk_manual_photo cannot use authorizeManualResend", async () => {
    const owner = await registerOwner("vk-manual-block");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("vk", [{ kind: "unknown", code: "vk_manual_photo", message: "manual" }]),
      ]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "manual");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt!.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      400,
      /недоступен/,
    );
  });

  it("stale attempt id rejected after newer unknown", async () => {
    const owner = await registerOwner("stale");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "a", message: "1" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "s1");
    const first = await prisma.publishAttempt.findFirstOrThrow({
      where: { jobId: job.id, kind: "unknown" },
    });
    await prisma.publishAttempt.create({
      data: {
        jobId: job.id,
        targetId: first.targetId,
        platform: "vk",
        kind: "unknown",
        attemptNumber: first.attemptNumber + 1,
        errorCode: "network_unknown",
        errorMessage: "newer",
        finishedAt: new Date(),
      },
    });
    const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: first.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      409,
      /устаревшая/,
    );
  });

  it("temporary_failure attempt cannot authorize manual resend (not unknown)", async () => {
    const owner = await registerOwner("temp");
    const post = await draft(owner, ["telegram"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([
        scripted("telegram", [{ kind: "temporary_failure", code: "rate", message: "slow" }]),
      ]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "temp");
    const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "telegram" } });
    const attempt = await prisma.publishAttempt.findFirstOrThrow({
      where: { jobId: job.id, kind: "temporary_failure" },
    });
    await expectAccess(
      publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
        targetId: target.id,
        publishAttemptId: attempt.id,
        checkedPlatformAbsence: true,
        acknowledgeDuplicateRisk: true,
      }),
      409,
      /неопределённым/,
    );
  });

  it("writes audit without secrets", async () => {
    const owner = await registerOwner("audit");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
    const publishing = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await publishing.enqueue(owner.userId, owner.workspaceId, post.id);
    await publishing.processJob(job.id, "aud");
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt!.id },
    });
    expect(audit.actorId).toBe(owner.userId);
    expect(audit.details).toMatch(/explicitUserAcknowledgement/);
    expect(audit.details).not.toMatch(/vk[12]\./);
  });

  it("authorize does not invoke queue dispatch (failed dispatch cannot bypass guard)", async () => {
    const owner = await registerOwner("no-dispatch");
    const post = await draft(owner, ["vk"]);
    await approve(owner, post.id);
  const setup = createPublishService(prisma, {
      queue: createInlineQueue(),
      adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "n", message: "m" }])]),
    });
    const job = await setup.enqueue(owner.userId, owner.workspaceId, post.id);
    await setup.processJob(job.id, "w");
    let queueCalls = 0;
    const brokenQueue: QueueDriver = {
      driver: "unconfigured",
      ready: false,
      async addPublishJob() {
        queueCalls += 1;
        throw new Error("queue down");
      },
    };
    const publishing = createPublishService(prisma, { queue: brokenQueue });
    const { target, attempt } = await unknownAttemptForPlatform(post.id, "vk");
    await publishing.authorizeManualResend(owner.userId, owner.workspaceId, {
      targetId: target.id,
      publishAttemptId: attempt!.id,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    expect(queueCalls).toBe(0);
    const row = await prisma.postTarget.findFirstOrThrow({ where: { id: target.id } });
    expect(row.status).toBe("requires_manual_check");
    expect(row.lastError).toMatch(/^manual_resend_pending:/);
    const dupAudit = await prisma.auditLog.count({
      where: { action: AUTHORIZE_MANUAL_RESEND_ACTION, entityId: attempt!.id },
    });
    expect(dupAudit).toBe(1);
  });

  it("postManualResendNeedsEnqueue hides enqueue while job is pending", () => {
    const attemptId = "att-1";
    const targets = [
      {
        id: "t1",
        status: "queued",
        lastError: manualResendMarker(attemptId),
      },
    ];
    expect(postManualResendNeedsEnqueue(targets, { status: "pending" })).toBe(false);
    expect(postManualResendNeedsEnqueue(targets, { status: "failed" })).toBe(true);
    expect(
      postManualResendNeedsEnqueue(
        [{ id: "t2", status: "requires_manual_check", lastError: manualResendPendingMarker(attemptId) }],
        { status: "pending" },
      ),
    ).toBe(true);
  });
});