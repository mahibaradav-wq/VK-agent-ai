import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "next-auth/jwt";

import { getAppContext, PROJECT_COOKIE } from "@/modules/access/app-context";
import type { createProject as CreateProjectAction } from "@/modules/projects/actions";
import { createAuthService } from "@/modules/auth/auth-service";
import { PERSONAL_ACTIVE_PROJECT_LIMIT } from "@/modules/cabinet/limits";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";

const TEST_SECRET = "create-project-cookie-test-secret-not-for-production";
const COOKIE_NAME = "authjs.session-token";

const cookieJar = vi.hoisted(() => ({ value: "" }));
const cookieWrites = vi.hoisted(() => ({ set: vi.fn(), delete: vi.fn() }));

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
      set: cookieWrites.set,
      delete: cookieWrites.delete,
      getAll: () => [],
      has: () => false,
    }),
  };
});

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

const authService = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);
const idle = { status: "idle" as const, message: "" };
let createProject: typeof CreateProjectAction;

async function createOwner(label: string) {
  const address = `create-project.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await authService.register(address, "password123")).ok).toBe(true);
  const mail = await prisma.devMailMessage.findFirstOrThrow({
    where: { to: address, kind: "verify_email" },
    orderBy: { createdAt: "desc" },
  });
  const token = new URL(mail.url!, "http://127.0.0.1:3000").searchParams.get("token")!;
  expect((await authService.verifyEmail(token)).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  const workspaceId = user.memberships[0]!.workspaceId;
  const starter = await prisma.project.findFirstOrThrow({ where: { workspaceId } });
  return { address, userId: user.id, workspaceId, starterProjectId: starter.id, sessionVersion: user.sessionVersion };
}

async function sessionCookie(owner: { userId: string; address: string; sessionVersion: number }) {
  const jwt = await encode({
    token: { sub: owner.userId, email: owner.address, sessionVersion: owner.sessionVersion },
    secret: TEST_SECRET,
    salt: COOKIE_NAME,
    maxAge: 3600,
  });
  return `${COOKIE_NAME}=${jwt}`;
}

function projectForm(workspaceId: string, name: string) {
  const form = new FormData();
  form.set("workspaceId", workspaceId);
  form.set("name", name);
  return form;
}

describe("createProject Server Action: active project cookie", () => {
  beforeAll(async () => {
    process.env.AUTH_SECRET = TEST_SECRET;
    process.env.AUTH_URL = "http://127.0.0.1:3000";
    await prisma.$connect();
    ({ createProject } = await import("@/modules/projects/actions"));
  });

  beforeEach(() => {
    cookieJar.value = "";
    cookieWrites.set.mockClear();
    cookieWrites.delete.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("sets PROJECT_COOKIE when no active project is selected, with httpOnly/lax/root path", async () => {
    const owner = await createOwner("ok");
    const auth = await sessionCookie(owner);
    cookieJar.value = auth;

    await expect(createProject(idle, projectForm(owner.workspaceId, "Новый бренд"))).resolves.toEqual({
      status: "success",
      message: "Проект создан.",
    });

    const created = await prisma.project.findFirstOrThrow({ where: { workspaceId: owner.workspaceId, name: "Новый бренд" } });
    expect(cookieWrites.set).toHaveBeenCalledTimes(1);
    expect(cookieWrites.set).toHaveBeenCalledWith(PROJECT_COOKIE, created.id, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: false,
    });
    expect(cookieWrites.delete).not.toHaveBeenCalled();

    cookieJar.value = `${auth}; ${PROJECT_COOKIE}=${cookieWrites.set.mock.calls[0]![1]}`;
    const context = await getAppContext(owner.userId);
    expect(context.activeProject?.id).toBe(created.id);
  });

  it("does not replace an existing active project cookie on create", async () => {
    const owner = await createOwner("keep-active");
    const auth = await sessionCookie(owner);
    cookieJar.value = `${auth}; ${PROJECT_COOKIE}=${owner.starterProjectId}`;

    await expect(createProject(idle, projectForm(owner.workspaceId, "Ещё один проект"))).resolves.toMatchObject({
      status: "success",
    });

    expect(cookieWrites.set).not.toHaveBeenCalled();
    const context = await getAppContext(owner.userId);
    expect(context.activeProject?.id).toBe(owner.starterProjectId);
  });

  it("marks the cookie secure in production", async () => {
    const owner = await createOwner("prod");
    cookieJar.value = await sessionCookie(owner);
    vi.stubEnv("NODE_ENV", "production");

    await expect(createProject(idle, projectForm(owner.workspaceId, "Прод проект"))).resolves.toMatchObject({
      status: "success",
    });

    const created = await prisma.project.findFirstOrThrow({ where: { workspaceId: owner.workspaceId, name: "Прод проект" } });
    expect(cookieWrites.set).toHaveBeenCalledTimes(1);
    expect(cookieWrites.set).toHaveBeenCalledWith(PROJECT_COOKIE, created.id, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: true,
    });
  });

  it("does not touch the project cookie when creation fails", async () => {
    const owner = await createOwner("fail");
    const stranger = await createOwner("fail-stranger");
    const auth = await sessionCookie(owner);
    cookieJar.value = `${auth}; ${PROJECT_COOKIE}=${owner.starterProjectId}`;

    await expect(createProject(idle, projectForm(owner.workspaceId, "x"))).resolves.toMatchObject({
      status: "invalid",
      message: expect.stringMatching(/минимум 2 символа/),
    });
    await expect(createProject(idle, projectForm(stranger.workspaceId, "Чужой кабинет"))).resolves.toMatchObject({
      status: "invalid",
    });

    const active = await prisma.project.count({ where: { workspaceId: owner.workspaceId, archivedAt: null } });
    for (let i = active; i < PERSONAL_ACTIVE_PROJECT_LIMIT; i += 1) {
      await projects.create(owner.userId, owner.workspaceId, { name: `Заполнитель ${i}` });
    }
    await expect(createProject(idle, projectForm(owner.workspaceId, "Сверх лимита"))).resolves.toMatchObject({
      status: "invalid",
      message: expect.stringMatching(/не больше/),
    });

    cookieJar.value = `${PROJECT_COOKIE}=${owner.starterProjectId}`;
    await expect(createProject(idle, projectForm(owner.workspaceId, "Без сессии"))).resolves.toMatchObject({
      status: "invalid",
      message: expect.stringMatching(/авторизация/i),
    });

    expect(cookieWrites.set).not.toHaveBeenCalled();
    expect(cookieWrites.delete).not.toHaveBeenCalled();
    expect(
      await prisma.project.count({
        where: { workspaceId: owner.workspaceId, name: { in: ["x", "Сверх лимита", "Без сессии"] } },
      }),
    ).toBe(0);
    expect(await prisma.project.count({ where: { workspaceId: stranger.workspaceId, name: "Чужой кабинет" } })).toBe(0);
  });
});
