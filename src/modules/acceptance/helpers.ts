import { expect } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createProjectService } from "@/modules/projects/project-service";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://127.0.0.1:3000");
const projects = createProjectService(prisma);

export const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

export async function expectAccess(promise: Promise<unknown>, status: 400 | 403 | 404 | 409) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status });
}

export async function registerOwner(label: string) {
  const address = `p28.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address.trim().toLowerCase() },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]!.workspaceId;
  const project = await projects.create(user.id, workspaceId, { name: `P2.8 ${label}` });
  return { address, userId: user.id, workspaceId, projectId: project.id };
}

export async function addMember(workspaceId: string, role: "Viewer" | "Editor" | "Approver" | "Admin", label: string) {
  const member = await registerOwner(label);
  await prisma.workspaceMember.create({
    data: { workspaceId, userId: member.userId, role },
  });
  return member;
}
