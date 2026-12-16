# Project isolation migration (`20261215220000_project_isolation_scope`)

This document describes the **integration branch** migration behavior (corrected in `cursor/pr78-pr80-integration-ee77`). PR #80’s branch still contains the original SQL; the integration branch fixes backfill and preflight.

## Legacy backfill

For each workspace, legacy `VkWatchCredential`, `VkWatchCommunity`, and `MediaAsset` rows (without `projectId`) are updated to the **oldest active** `Project` in that workspace (`archivedAt IS NULL`, `ORDER BY createdAt ASC, id ASC`). **Every** row in each table is updated via `workspaceId`, not a single row per workspace.

## Preflight (before DDL)

If any row exists in one of those three tables for a workspace that has **no** active project, the migration raises an exception and **stops before any schema change**. Existing rows and table layout remain unchanged.

## No automatic deletion

The migration does **not** delete legacy rows. Rows that cannot be assigned a `projectId` cause a hard stop at preflight (preferred) or a post-update assertion, not `DELETE`.

## Operator action when preflight fails

Create or un-archive at least one project in the affected workspace, then re-run `prisma migrate deploy`. Do not rely on the migration to remove orphan data.

## After deploy: cascade deletes (not part of migration)

The migration does not delete rows. Foreign keys on `projectId` use `ON DELETE CASCADE` at runtime: deleting a `Project` removes that project's `VkWatchCredential`, `VkWatchCommunity` (and snapshots), and `MediaAsset` rows. See [`project-isolation-on-delete-cascade.md`](./project-isolation-on-delete-cascade.md).