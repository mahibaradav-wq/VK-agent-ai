import { describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { localDateTimeToUtc } from "@/modules/calendar/timezone";
import { createProjectService } from "@/modules/projects/project-service";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const ideas = createContentIdeaService(prisma);

async function registerOwner(label: string) {
  const address = `p26.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address.trim().toLowerCase() },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

async function expectAccess(promise: Promise<unknown>, status: 400 | 404 | 409) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status });
}

describe("P2.6 restore and schedule outcomes", () => {
  it("restores a previous version successfully", async () => {
    const owner = await registerOwner("restore-ok");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Версии",
      brief: "restore",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;
    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
      title: "v2",
      body: "новый текст",
    });
    const restored = await ideas.restoreVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, 1);
    expect(restored.promptKind).toBe("restore:v1");
  });

  it("rejects restore of a missing version", async () => {
    const owner = await registerOwner("restore-miss");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Версии",
      brief: "restore",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;
    await expectAccess(
      ideas.restoreVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, 99),
      404,
    );
  });

  it("schedules a draft successfully", async () => {
    const owner = await registerOwner("sched-ok");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Слот",
      brief: "plan",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;
    const when = localDateTimeToUtc("2026-12-12T16:00", "Europe/Moscow");
    const row = await ideas.scheduleDraft(owner.userId, owner.workspaceId, owner.projectId, vk.id, when);
    expect(row.status).toBe("scheduled");
    expect(row.scheduledAt?.toISOString()).toBe(when.toISOString());
  });

  it("rejects scheduling while a draft is queued", async () => {
    const owner = await registerOwner("sched-fail");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Слот",
      brief: "plan",
    });
    const vk = idea.drafts.find((d) => d.platform === "vk")!;
    await prisma.platformDraft.update({ where: { id: vk.id }, data: { status: "queued" } });
    await expectAccess(
      ideas.scheduleDraft(
        owner.userId,
        owner.workspaceId,
        owner.projectId,
        vk.id,
        localDateTimeToUtc("2026-12-12T16:00", "Europe/Moscow"),
      ),
      409,
    );
  });
});
