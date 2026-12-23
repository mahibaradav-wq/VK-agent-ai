# Project isolation — `ON DELETE CASCADE` on `projectId` FKs

This note complements [`project-isolation-migration.md`](./project-isolation-migration.md). It does **not** change product behavior; it records an audit conclusion.

## Migration vs runtime deletion

| Phase | Behavior |
|-------|----------|
| **Migration** `20261215220000_project_isolation_scope` | No `DELETE` of legacy rows. Preflight stops before DDL if backfill is impossible. Successful path only `UPDATE`s `projectId`. |
| **Runtime** after deploy | Deleting a `Project` row cascades to scoped children per Prisma/SQL FK definitions. |

## Foreign keys (Prisma → PostgreSQL)

| Child table | Column → `Project.id` | `onDelete` in schema | Effect when `Project` is removed |
|-------------|----------------------|----------------------|----------------------------------|
| `VkWatchCredential` | `projectId` | `Cascade` | Credentials for that project are removed. |
| `VkWatchCommunity` | `projectId` | `Cascade` | Communities for that project are removed; `VkWatchSnapshot` rows cascade from community (`onDelete: Cascade`). |
| `MediaAsset` | `projectId` | `Cascade` | Media rows for that project are removed; `PostMedia` links cascade from `MediaAsset`. |

`Workspace` and `User` relations on these tables also use `Cascade` where defined; project-scoped isolation adds an additional cascade path through `projectId`.

## Business impact

1. **Hard delete of a project** removes VK Watch state, snapshots, and media assets tied to that project—not merely archives them.
2. **Posts** reference `projectId` with `Cascade` on `Post`; deleting a project can remove posts and downstream publish/schedule data for that project.
3. **Archiving** (`Project.archivedAt`) does not delete children; only an actual `DELETE` on `Project` triggers cascade.

## Alternatives (not implemented)

| Option | Tradeoff |
|--------|----------|
| `ON DELETE RESTRICT` | Prevents project delete while children exist; requires explicit cleanup or transfer. |
| `ON DELETE SET NULL` | Would need nullable `projectId` again and breaks project isolation invariants. |
| Soft-delete only | Aligns with `archivedAt`; no schema change to FKs if delete is never issued. |

## Recommendation (audit only)

Keep **`ON DELETE CASCADE`** for the integration release **unless** product policy requires recoverable project deletion. If operators must delete projects in production, runbook should state that VK Watch history, snapshots, and media for that project are removed with the project. Prefer **archive** over delete when data retention matters.

No change to FK actions was made during the integration audit without owner approval.