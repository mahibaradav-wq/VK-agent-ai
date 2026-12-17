import { createAuthService } from "../src/modules/auth/auth-service";
import { createCollaborationService } from "../src/modules/collaboration/collaboration-service";
import { createPostService } from "../src/modules/posts/post-service";
import { createProjectService } from "../src/modules/projects/project-service";
import { createPublishService } from "../src/modules/publishing/publish-service";
import { prisma } from "../src/server/db/prisma";
import { createInlineQueue } from "../src/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "../src/server/social";

const auth = createAuthService(prisma, process.env.AUTH_URL ?? "http://127.0.0.1:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);

function scripted(platform: string, outcomes: PublishOutcome[]): SocialAdapter {
  let calls = 0;
  return {
    platform,
    async publish() {
      calls += 1;
      return outcomes[Math.min(calls - 1, outcomes.length - 1)]!;
    },
  };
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

export async function seedManualResendPost(label: string) {
  const ownerEmail = `${label}.owner.${Date.now()}@example.test`;
  const owner = await registerVerified(ownerEmail);
  const workspaceId = owner.memberships[0]!.workspaceId;

  const project = await projects.create(owner.id, workspaceId, { name: `E2E ${label}` });
  const post = await posts.create(owner.id, workspaceId, project.id, "E2E manual resend");
  await posts.saveDraft(owner.id, workspaceId, post.id, {
    title: "E2E заголовок",
    body: "E2E текст",
    platforms: ["vk"],
    mediaIds: [],
  });
  await collab.submitForApproval(owner.id, workspaceId, post.id);
  await collab.approve(owner.id, workspaceId, post.id, "E2E ok");

  const publishing = createPublishService(prisma, {
    queue: createInlineQueue(),
    adapters: createAdapterRegistry([scripted("vk", [{ kind: "unknown", code: "network_unknown", message: "lost" }])]),
  });
  const job = await publishing.enqueue(owner.id, workspaceId, post.id);
  await publishing.processJob(job.id, `e2e-${label}`);

  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });

  return {
    postId: post.id,
    targetId: target.id,
    ownerEmail,
    ownerPassword: "password123",
    async readTarget() {
      return prisma.postTarget.findUniqueOrThrow({ where: { id: target.id } });
    },
    async auditCount() {
      const attempt = await prisma.publishAttempt.findFirstOrThrow({
        where: { targetId: target.id, kind: "unknown" },
      });
      return prisma.auditLog.count({
        where: { action: "AUTHORIZE_MANUAL_RESEND", entityId: attempt.id },
      });
    },
  };
}