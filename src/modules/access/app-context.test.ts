import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PROJECT_COOKIE, WORKSPACE_COOKIE, getAppContext } from "@/modules/access/app-context";
import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";

const cookieStore = vi.hoisted(() => ({
  values: new Map<string, string>(),
  deleted: [] as string[],
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieStore.values.get(name);
      return value ? { name, value } : undefined;
    },
    delete: (name: string) => {
      cookieStore.deleted.push(name);
      cookieStore.values.delete(name);
    },
    set: () => undefined,
  }),
}));

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);

function email(label: string) {
  return `${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

describe("getAppContext project cookie", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("does not auto-select the first project when the cookie is missing or invalid", async () => {
    const address = email("ctx-cookie");
    const registered = await auth.register(address, "password123");
    expect(registered.ok).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({
      where: { email: address },
      include: { memberships: true },
    });
    const workspaceId = user.memberships[0]?.workspaceId ?? "";
    const extraA = await projects.create(user.id, workspaceId, { name: "Первый" });
    const extraB = await projects.create(user.id, workspaceId, { name: "Второй" });

    cookieStore.values.clear();
    cookieStore.deleted = [];
    cookieStore.values.set(WORKSPACE_COOKIE, workspaceId);

    const withoutProject = await getAppContext(user.id);
    expect(withoutProject.projects.length).toBeGreaterThanOrEqual(2);
    expect(withoutProject.projects.map((item) => item.id)).toEqual(
      expect.arrayContaining([extraA.id, extraB.id]),
    );
    expect(withoutProject.activeProject).toBeNull();

    cookieStore.values.set(PROJECT_COOKIE, "not-a-real-project-id");
    const stale = await getAppContext(user.id);
    expect(stale.activeProject).toBeNull();
    expect(cookieStore.deleted).toContain(PROJECT_COOKIE);

    const valid = await prisma.project.findFirstOrThrow({ where: { workspaceId } });
    cookieStore.deleted = [];
    cookieStore.values.set(PROJECT_COOKIE, valid.id);
    const withValid = await getAppContext(user.id);
    expect(withValid.activeProject?.id).toBe(valid.id);
  });

  it("auto-selects the only active project when the cookie is missing", async () => {
    const address = email("ctx-single");
    const registered = await auth.register(address, "password123");
    expect(registered.ok).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({
      where: { email: address },
      include: { memberships: true },
    });
    const workspaceId = user.memberships[0]?.workspaceId ?? "";
    const only = await prisma.project.findFirstOrThrow({ where: { workspaceId, archivedAt: null } });

    cookieStore.values.clear();
    cookieStore.deleted = [];
    cookieStore.values.set(WORKSPACE_COOKIE, workspaceId);

    const context = await getAppContext(user.id);
    expect(context.projects).toHaveLength(1);
    expect(context.activeProject?.id).toBe(only.id);
  });
});