import type { WorkspaceRole } from "@prisma/client";

export const workspaceRoles = ["Viewer", "Approver", "Editor", "Admin", "Owner"] as const satisfies readonly WorkspaceRole[];

export const roleRank: Record<WorkspaceRole, number> = {
  Viewer: 0,
  Approver: 1,
  Editor: 2,
  Admin: 3,
  Owner: 4,
};

export type Permission =
  | "workspace.view"
  | "workspace.update"
  | "members.view"
  | "members.add"
  | "members.changeRole"
  | "project.view"
  | "project.create"
  | "project.update"
  | "project.archive"
  | "post.view"
  | "post.create"
  | "post.update"
  | "media.view"
  | "media.upload"
  | "social.view"
  | "social.connect"
  | "ai.view"
  | "ai.connect"
  | "ai.generate"
  | "analytics.view"
  | "analytics.collect"
  | "post.approve"
  | "comment.create"
  | "billing.view"
  | "billing.manage";

const rolePermissions: Record<WorkspaceRole, Permission[]> = {
  Viewer: [
    "workspace.view",
    "members.view",
    "project.view",
    "post.view",
    "media.view",
    "social.view",
    "ai.view",
    "analytics.view",
    "billing.view",
  ],
  Approver: [
    "workspace.view",
    "members.view",
    "project.view",
    "post.view",
    "media.view",
    "social.view",
    "ai.view",
    "analytics.view",
    "post.approve",
    "comment.create",
    "billing.view",
  ],
  Editor: [
    "workspace.view",
    "members.view",
    "project.view",
    "project.create",
    "project.update",
    "post.view",
    "post.create",
    "post.update",
    "media.view",
    "media.upload",
    "social.view",
    "ai.view",
    "ai.generate",
    "analytics.view",
    "analytics.collect",
    "comment.create",
    "billing.view",
  ],
  Admin: [
    "workspace.view",
    "workspace.update",
    "members.view",
    "members.add",
    "members.changeRole",
    "project.view",
    "project.create",
    "project.update",
    "project.archive",
    "post.view",
    "post.create",
    "post.update",
    "media.view",
    "media.upload",
    "social.view",
    "social.connect",
    "ai.view",
    "ai.connect",
    "ai.generate",
    "analytics.view",
    "analytics.collect",
    "post.approve",
    "comment.create",
    "billing.view",
    "billing.manage",
  ],
  Owner: [
    "workspace.view",
    "workspace.update",
    "members.view",
    "members.add",
    "members.changeRole",
    "project.view",
    "project.create",
    "project.update",
    "project.archive",
    "post.view",
    "post.create",
    "post.update",
    "media.view",
    "media.upload",
    "social.view",
    "social.connect",
    "ai.view",
    "ai.connect",
    "ai.generate",
    "analytics.view",
    "analytics.collect",
    "post.approve",
    "comment.create",
    "billing.view",
    "billing.manage",
  ],
};

export function hasPermission(role: WorkspaceRole, permission: Permission) {
  return rolePermissions[role].includes(permission);
}

export function canAssignRole(actorRole: WorkspaceRole, nextRole: WorkspaceRole) {
  return roleRank[actorRole] > roleRank[nextRole];
}

export function canManageMember(actorRole: WorkspaceRole, targetRole: WorkspaceRole) {
  return roleRank[actorRole] > roleRank[targetRole];
}

export function assignableRoles(actorRole: WorkspaceRole) {
  return workspaceRoles.filter((role) => canAssignRole(actorRole, role));
}

export function parseWorkspaceRole(value: string): WorkspaceRole {
  if ((workspaceRoles as readonly string[]).includes(value)) {
    return value as WorkspaceRole;
  }

  throw new AccessError(403, "Неизвестная роль.");
}

export class AccessError extends Error {
  constructor(
    public status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export function assertWorkspaceBound<T extends { workspaceId: string }>(
  workspaceId: string,
  resource: T | null,
  label: string,
): asserts resource is T {
  if (!resource) {
    throw new AccessError(404, `${label} не найден.`);
  }

  if (resource.workspaceId !== workspaceId) {
    throw new AccessError(403, `${label} принадлежит другому рабочему пространству.`);
  }
}


export function assertActiveProject<T extends { workspaceId: string; archivedAt: Date | null }>(
  workspaceId: string,
  project: T | null,
): asserts project is T {
  assertWorkspaceBound(workspaceId, project, "Проект");
  if (project.archivedAt) {
    throw new AccessError(409, "Архивный проект нельзя открыть или изменить. Выберите активный проект.");
  }
}

export function assertProjectResource<T extends { workspaceId: string; projectId: string }>(
  workspaceId: string,
  projectId: string,
  resource: T | null,
  label: string,
): asserts resource is T {
  assertWorkspaceBound(workspaceId, resource, label);
  if (resource.projectId !== projectId) {
    throw new AccessError(403, `${label} принадлежит другому проекту.`);
  }
}
