import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";
import { findProjectVkAccount } from "@/server/social/resolve-account";

const authService = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);

async function createOwnerWorkspace(tag: string) {
  const email = `studio-vk.${tag}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await authService.register(email, "password123")).ok).toBe(true);
  const mail = await prisma.devMailMessage.findFirstOrThrow({
    where: { to: email, kind: "verify_email" },
    orderBy: { createdAt: "desc" },
  });
  const token = new URL(mail.url ?? "", "http://localhost:3000").searchParams.get("token") ?? "";
  expect((await authService.verifyEmail(token)).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { memberships: true } });
  return { userId: user.id, workspaceId: user.memberships[0]!.workspaceId };
}

function vkAccount(
  workspaceId: string,
  projectId: string | null,
  displayName: string,
  status: "connected" | "requires_setup" = "connected",
) {
  return prisma.socialAccount.create({
    data: {
      workspaceId,
      projectId,
      platform: "vk",
      displayName,
      status,
      capabilities: { create: [{ name: "publish_carousel", enabled: true }] },
    },
  });
}

describe("Studio VK account: only the active project's connection", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("returns the connected VK account whose projectId equals the active project", async () => {
    const owner = await createOwnerWorkspace("exact");
    const active = await projects.create(owner.userId, owner.workspaceId, { name: "Активный" });
    const other = await projects.create(owner.userId, owner.workspaceId, { name: "Другой" });

    const exact = await vkAccount(owner.workspaceId, active.id, "VK активного проекта");
    // Newer rows that must not win: the workspace-global token, another project's account,
    // an unfinished VK setup in this project, and a non-VK account of this project.
    await vkAccount(owner.workspaceId, null, "VK без проекта");
    await vkAccount(owner.workspaceId, other.id, "VK другого проекта");
    await vkAccount(owner.workspaceId, active.id, "VK не подключён", "requires_setup");
    await prisma.socialAccount.create({
      data: {
        workspaceId: owner.workspaceId,
        projectId: active.id,
        platform: "telegram",
        displayName: "TG активного проекта",
        status: "connected",
      },
    });

    const found = await findProjectVkAccount(prisma, owner.workspaceId, active.id);
    expect(found?.id).toBe(exact.id);
    expect(found?.projectId).toBe(active.id);
    expect(found?.capabilities.map((item) => item.name)).toEqual(["publish_carousel"]);
  });

  it("does not show a workspace-global VK account (projectId=null) as connected to the project", async () => {
    const owner = await createOwnerWorkspace("global");
    const active = await projects.create(owner.userId, owner.workspaceId, { name: "Активный" });
    await vkAccount(owner.workspaceId, null, "VK без проекта");

    await expect(findProjectVkAccount(prisma, owner.workspaceId, active.id)).resolves.toBeNull();
  });

  it("does not show another project's VK account", async () => {
    const owner = await createOwnerWorkspace("other");
    const active = await projects.create(owner.userId, owner.workspaceId, { name: "Активный" });
    const other = await projects.create(owner.userId, owner.workspaceId, { name: "Другой" });
    await vkAccount(owner.workspaceId, other.id, "VK другого проекта");

    await expect(findProjectVkAccount(prisma, owner.workspaceId, active.id)).resolves.toBeNull();
  });

  it("does not match a row from another workspace even if it points at the active project id", async () => {
    const owner = await createOwnerWorkspace("ws-a");
    const stranger = await createOwnerWorkspace("ws-b");
    const active = await projects.create(owner.userId, owner.workspaceId, { name: "Активный" });
    await vkAccount(stranger.workspaceId, active.id, "VK чужого кабинета");

    await expect(findProjectVkAccount(prisma, owner.workspaceId, active.id)).resolves.toBeNull();
  });

  it.each([null, undefined, ""])("returns null without querying when there is no active project (%s)", async (projectId) => {
    const owner = await createOwnerWorkspace("none");
    await vkAccount(owner.workspaceId, null, "VK без проекта");
    const findFirst = vi.spyOn(prisma.socialAccount, "findFirst");

    await expect(findProjectVkAccount(prisma, owner.workspaceId, projectId)).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });
});
