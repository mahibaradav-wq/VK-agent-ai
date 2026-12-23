# Composite `projectId` foreign keys — integrity notes

Audit artifact for integration branch `cursor/pr78-pr80-integration-ee77`. No schema change beyond existing migration.

## Scope

| Table | FK to `Project` | Workspace FK |
|-------|-----------------|--------------|
| `MediaAsset` | `projectId` → `Project.id` ON DELETE CASCADE | `workspaceId` → `Workspace` |
| `VkWatchCredential` | `projectId` | `workspaceId` |
| `VkWatchCommunity` | `projectId` | `workspaceId` |

Prisma does not declare a composite `(workspaceId, projectId)` FK to `Project`; isolation is enforced in application code (`assertActiveProject`, `assertProjectResource`). The database guarantees:

1. Each `projectId` references an existing `Project`.
2. `workspaceId` on the row must match that project's workspace (app invariant, not a DB composite FK).

## Why composite DB FKs were not added

- PostgreSQL would require `Project` to expose `UNIQUE (id, workspaceId)` (already true by `id` alone, but composite FK wants both columns on child matching parent).
- Prisma models use single-column `projectId`; adding composite FK is a breaking migration with little gain if app already binds project to workspace on every mutation.

## Regression coverage

- `src/server/db/project-isolation-migration.test.ts` — backfill, preflight, post-migrate `*_projectId_fkey` and `confdeltype = c`.
- `src/server/db/migrations.test.ts` — full deploy drift 0 vs `schema.prisma`.

Runtime cascade semantics: see [`project-isolation-on-delete-cascade.md`](./project-isolation-on-delete-cascade.md).