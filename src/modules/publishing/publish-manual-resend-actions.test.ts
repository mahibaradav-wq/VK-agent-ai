import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "next-auth/jwt";

import { createAuthService } from "@/modules/auth/auth-service";
import { createCollaborationService } from "@/modules/collaboration/collaboration-service";
import { createPostService } from "@/modules/posts/post-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createWorkspaceService } from "@/modules/workspaces/workspace-service";
import { createPublishService } from "@/modules/publishing/publish-service";
import { prisma } from "@/server/db/prisma";
import { createInlineQueue } from "@/server/queue";
import { createAdapterRegistry, type PublishOutcome, type SocialAdapter } from "@/server/social";

const TEST_SECRET = "p231-manual-resend-actions-test-secret";
const COOKIE_NAME = "authjs.session-token";

const cookieJar = vi.hoisted(() => ({ value: "" }));

vi.hoisted(() => {
  process.env.AUTH_SECRET = "p231-manual-resend-actions-test-secret";
  process.env.AUTH_URL = "http://127.0.0.1:3000";
});

vi.mock("next/headers", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("next/headers");
  return {
    ...actual,
    headers: async () =>
      new Headers({
        cookie: cookieJar.value,
        host: "127.0.0.1:3000",
        "x-forwarded-proto": "http",
        "x-real-ip": "127.0.0.1",
      }),
    cookies: async () => ({
      get: (name: string) => {
        const part = cookieJar.value
          .split(";")
          .map((chunk) => chunk.trim())
          .find((chunk) => chunk.startsWith(`${name}=`));
        return part ? { name, value: part.slice(name.length + 1) } : undefined;
      },
      set: vi.fn(),
      delete: vi.fn(),
      getAll: () => [],
      has: () => false,
    }),
  };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const posts = createPostService(prisma);
const projects = createProjectService(prisma);
const collab = createCollaborationService(prisma);
const workspaces = createWorkspaceService(prisma);

function email(label: string) {
  return `p231.act.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function registerVerified(label: string) {
  const address = email(label);
  expect((await auth.register(address, "password123")).ok).toBe(true);
  await prisma.user.update({
    where: { email: address.trim().toLowerCase() },
    data: { emailVerified: new Date() },
  });
  return prisma.user.findUniqueOrThrow({
    where: { email: address.trim().toLowerCase() },
    include: { memberships: true },
  });
}

async function mintCookie(user: { id: string; email: string; sessionVersion: number }) {
  const jwt = await encode({
    token: { sub: user.id, email: user.email, sessionVersion: user.sessionVersion },
    secret: TEST_SECRET,
    salt: COOKIE_NAME,
    maxAge: 3600,
  });
  return `${COOKIE_NAME}=${jwt}`;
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

async function unknownFixture(label: string) {
  const owner = await registerVerified(`${label}-owner`);
  const editor = await registerVerified(`${label}-editor`);
  const workspaceId = owner.memberships[0]!.workspaceId;
  await workspaces.addMember(owner.id, workspaceId, editor.email!, "Editor");
  const editorReloaded = await prisma.user.findUniqueOrThrow({ where: { id: editor.id } });
  const project = await projects.create(owner.id, workspaceId, { name: `Act ${label}` });
  const post = await posts.create(owner.id, workspaceId, project.id, "Act");
  await posts.saveDraft(owner.id, workspaceId, post.id, {
    title: "Заг",
    body: "Текст",
    platforms: ["vk"],
    mediaIds: [],
  });
  await collab.submitForApproval(owner.id, workspaceId, post.id);
  await collab.approve(owner.id, workspaceId, post.id, "ok");
  const vk = scripted("vk", [
    { kind: "unknown", code: "network_unknown", message: "lost" },
    { kind: "success", externalId: "vk" },
  ]);
  const publishing = createPublishService(prisma, {
    queue: createInlineQueue(),
    adapters: createAdapterRegistry([vk]),
  });
  const job = await publishing.enqueue(owner.id, workspaceId, post.id);
  await publishing.processJob(job.id, label);
  const target = await prisma.postTarget.findFirstOrThrow({ where: { postId: post.id, platform: "vk" } });
  const attempt = await prisma.publishAttempt.findFirstOrThrow({
    where: { targetId: target.id, kind: "unknown" },
  });
  return { owner, editor: editorReloaded, workspaceId, postId: post.id, targetId: target.id, attemptId: attempt.id };
}

function authorizeForm(
  workspaceId: string,
  postId: string,
  targetId: string,
  attemptId: string,
  opts?: { checked?: boolean; ack?: boolean },
) {
  const form = new FormData();
  form.set("workspaceId", workspaceId);
  form.set("postId", postId);
  form.set("targetId", targetId);
  form.set("publishAttemptId", attemptId);
  form.set("checkedPlatformAbsence", opts?.checked === false ? "0" : "1");
  form.set("acknowledgeDuplicateRisk", opts?.ack === false ? "0" : "1");
  return form;
}

describe("manual resend server actions (P2.3.1)", () => {
  beforeAll(async () => {
    process.env.AUTH_SECRET = TEST_SECRET;
    process.env.AUTH_URL = "http://127.0.0.1:3000";
    await prisma.$connect();
  });

  beforeEach(() => {
    cookieJar.value = "";
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("Owner authorizeManualResendPost succeeds with session cookie", async () => {
    const { authorizeManualResendPost } = await import("@/modules/publishing/actions");
    const fx = await unknownFixture("owner-ok");
    cookieJar.value = await mintCookie({
      id: fx.owner.id,
      email: fx.owner.email!,
      sessionVersion: fx.owner.sessionVersion,
    });
    const result = await authorizeManualResendPost(
      { status: "idle", message: "" },
      authorizeForm(fx.workspaceId, fx.postId, fx.targetId, fx.attemptId),
    );
    expect(result.status).toBe("success");
  });

  it("Editor session — authorizeManualResendPost rejected", async () => {
    const { authorizeManualResendPost } = await import("@/modules/publishing/actions");
    const fx = await unknownFixture("editor-deny");
    cookieJar.value = await mintCookie({
      id: fx.editor.id,
      email: fx.editor.email!,
      sessionVersion: fx.editor.sessionVersion,
    });
    const result = await authorizeManualResendPost(
      { status: "idle", message: "" },
      authorizeForm(fx.workspaceId, fx.postId, fx.targetId, fx.attemptId),
    );
    expect(result.status).toBe("invalid");
    expect(result.message).toMatch(/Owner|Admin|прав/i);
  });

  it("Editor cannot bypass with forged checked fields", async () => {
    const { authorizeManualResendPost } = await import("@/modules/publishing/actions");
    const fx = await unknownFixture("editor-forge");
    cookieJar.value = await mintCookie({
      id: fx.editor.id,
      email: fx.editor.email!,
      sessionVersion: fx.editor.sessionVersion,
    });
    const result = await authorizeManualResendPost(
      { status: "idle", message: "" },
      authorizeForm(fx.workspaceId, fx.postId, fx.targetId, fx.attemptId, { checked: true, ack: true }),
    );
    expect(result.status).toBe("invalid");
    expect(await prisma.auditLog.count({ where: { entityId: fx.attemptId } })).toBe(0);
  });

  it("foreign workspace owner cannot authorize target", async () => {
    const { authorizeManualResendPost } = await import("@/modules/publishing/actions");
    const fx = await unknownFixture("foreign");
    const outsider = await registerVerified("outsider");
    cookieJar.value = await mintCookie({
      id: outsider.id,
      email: outsider.email!,
      sessionVersion: outsider.sessionVersion,
    });
    const result = await authorizeManualResendPost(
      { status: "idle", message: "" },
      authorizeForm(fx.workspaceId, fx.postId, fx.targetId, fx.attemptId),
    );
    expect(result.status).toBe("invalid");
  });
});