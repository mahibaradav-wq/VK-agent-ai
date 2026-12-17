import { createAuthService } from "../src/modules/auth/auth-service";
import { createCollaborationService } from "../src/modules/collaboration/collaboration-service";
import { createPostService } from "../src/modules/posts/post-service";
import { createProjectService } from "../src/modules/projects/project-service";
import { createWorkspaceService } from "../src/modules/workspaces/workspace-service";
import { createPublishService } from "../src/modules/publishing/publish-service";
import { prisma } from "../src/server/db/prisma";
import { createInlineQueue } from "../src/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "../src/server/social";

const auth = createAuthService(prisma, process.env.AUTH_URL ?? "http://127.0.0.1:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);
const workspaces = createWorkspaceService(prisma);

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

async function registerVerified(email: string) {
  const registered = await auth.register(email, "password123");
  if (!registered.ok) {
    throw new Error(`register failed: ${registered.message}`);
  }
  const normalized = email.trim().toLowerCase();
  await prisma.user.update({
    where: { email: normalized },
    data: { emailVerified: new Date() },
  });
  return prisma.user.findUniqueOrThrow({
    where: { email: normalized },
    include: { memberships: true },
  });
}

export type ManualResendFixture = Awaited<ReturnType<typeof seedManualResendPost>>;

export async function seedManualResendPost(label: string, options?: { platforms?: string[] }) {
  const platforms = options?.platforms ?? ["vk"];
  const ownerEmail = `${label}.owner.${Date.now()}@example.test`;
  const editorEmail = `${label}.editor.${Date.now()}@example.test`;
  const owner = await registerVerified(ownerEmail);
  await registerVerified(editorEmail);
  const workspaceId = owner.memberships[0]!.workspaceId;
  await workspaces.addMember(owner.id, workspaceId, editorEmail, "Editor");
  const editor = await prisma.user.findUniqueOrThrow({ where: { email: editorEmail.trim().toLowerCase() } });

  const project = await projects.create(owner.id, workspaceId, { name: `E2E ${label}` });
  const post = await posts.create(owner.id, workspaceId, project.id, "E2E manual resend");
  await posts.saveDraft(owner.id, workspaceId, post.id, {
    title: "E2E заголовок",
    body: "E2E текст",
    platforms,
    mediaIds: [],
  });
  await collab.submitForApproval(owner.id, workspaceId, post.id);
  await collab.approve(owner.id, workspaceId, post.id, "E2E ok");

  const vkAdapter = scripted("vk", [
    { kind: "unknown", code: "network_unknown", message: "lost" },
    { kind: "success", externalId: "vk-e2e-ok" },
  ]);
  const tgAdapter = scripted("telegram", [{ kind: "temporary_failure", code: "rate", message: "slow" }]);
  const adapters = platforms.includes("vk") ? [vkAdapter] : [];
  if (platforms.includes("telegram")) {
    adapters.push(tgAdapter);
  }
  const publishing = createPublishService(prisma, {
    queue: createInlineQueue(),
    adapters: createAdapterRegistry(adapters),
  });
  const job = await publishing.enqueue(owner.id, workspaceId, post.id);
  await publishing.processJob(job.id, `e2e-${label}`);

  const target = await prisma.postTarget.findFirstOrThrow({
    where: { postId: post.id, platform: platforms.includes("vk") ? "vk" : platforms[0] },
  });
  const attempt = await prisma.publishAttempt.findFirstOrThrow({
    where: { targetId: target.id, kind: "unknown" },
  });

  return {
    postId: post.id,
    workspaceId,
    targetId: target.id,
    attemptId: attempt.id,
    jobId: job.id,
    ownerEmail,
    ownerPassword: "password123",
    editorUserId: editor.id,
    editorEmail,
    editorPassword: "password123",
    vkAdapter,
    tgAdapter,
    publishing,
    ownerId: owner.id,
    async readTarget(platform = target.platform) {
      return prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform } });
    },
    async auditCount() {
      return prisma.auditLog.count({
        where: { action: "AUTHORIZE_MANUAL_RESEND", entityId: attempt.id },
      });
    },
    async bumpVersion() {
      await posts.saveDraft(owner.id, workspaceId, post.id, {
        title: "E2E изменён",
        body: "Новая версия после unknown",
        platforms,
        mediaIds: [],
      });
    },
  };
}