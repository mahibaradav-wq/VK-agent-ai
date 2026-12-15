import { readdirSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMigrationDatabase,
  dropMigrationDatabase,
  type MigrationDb,
  psqlExec,
  psqlFile,
  psqlQuery,
} from "./migration-test-harness";

const ISOLATION_MIGRATION = "20261215220000_project_isolation_scope";
const ISOLATION_SQL = `prisma/migrations/${ISOLATION_MIGRATION}/migration.sql`;

function applyMigrationsUntilIsolation(db: MigrationDb) {
  const dirs = readdirSync("prisma/migrations")
    .filter((name) => name !== "migration_lock.toml")
    .sort();
  for (const dir of dirs) {
    if (dir === ISOLATION_MIGRATION) {
      break;
    }
    psqlFile(db, `prisma/migrations/${dir}/migration.sql`);
  }
}

function seedLegacyIsolationFixtures(db: MigrationDb) {
  psqlExec(db, `
INSERT INTO "User" (id, email, "passwordHash", "createdAt", "updatedAt")
VALUES ('user_seed', 'isolation-mig@example.test', 'hash', NOW(), NOW());

INSERT INTO "Workspace" (id, name, "createdAt", "updatedAt") VALUES
  ('ws_multi', 'Multi assets', NOW(), NOW()),
  ('ws_a', 'Workspace A', NOW(), NOW()),
  ('ws_b', 'Workspace B', NOW(), NOW());

INSERT INTO "Project" (id, "workspaceId", name, "archivedAt", "createdAt", "updatedAt") VALUES
  ('proj_multi_old', 'ws_multi', 'Oldest active', NULL, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z'),
  ('proj_multi_new', 'ws_multi', 'Newer active', NULL, '2021-06-01T00:00:00Z', '2021-06-01T00:00:00Z'),
  ('proj_a', 'ws_a', 'Project A', NULL, '2020-02-01T00:00:00Z', '2020-02-01T00:00:00Z'),
  ('proj_b', 'ws_b', 'Project B', NULL, '2020-03-01T00:00:00Z', '2020-03-01T00:00:00Z');

INSERT INTO "VkWatchCredential" (id, "workspaceId", "encryptedToken", "connectedById", "createdAt", "updatedAt")
VALUES ('cred_multi', 'ws_multi', 'enc', 'user_seed', NOW(), NOW());

INSERT INTO "VkWatchCommunity" (id, "workspaceId", source, "screenName", "displayName", "createdAt", "updatedAt")
SELECT
  'comm_multi_' || g,
  'ws_multi',
  'vk',
  'screen_' || g,
  'Community ' || g,
  NOW(),
  NOW()
FROM generate_series(1, 10) AS g;

INSERT INTO "MediaAsset" (id, "workspaceId", "uploadedById", "originalName", "mimeType", "sizeBytes", "storageKey", "storageDriver", "createdAt")
SELECT
  'media_multi_' || g,
  'ws_multi',
  'user_seed',
  'file-' || g || '.png',
  'image/png',
  100,
  'ws_multi/legacy-' || g,
  'local',
  NOW()
FROM generate_series(1, 5) AS g;

INSERT INTO "MediaAsset" (id, "workspaceId", "uploadedById", "originalName", "mimeType", "sizeBytes", "storageKey", "storageDriver", "createdAt")
VALUES
  ('media_a_1', 'ws_a', 'user_seed', 'a1.png', 'image/png', 50, 'ws_a/a1', 'local', NOW()),
  ('media_a_2', 'ws_a', 'user_seed', 'a2.png', 'image/png', 50, 'ws_a/a2', 'local', NOW()),
  ('media_b_1', 'ws_b', 'user_seed', 'b1.png', 'image/png', 50, 'ws_b/b1', 'local', NOW()),
  ('media_b_2', 'ws_b', 'user_seed', 'b2.png', 'image/png', 50, 'ws_b/b2', 'local', NOW());
`);
}

function seedWorkspaceWithoutActiveProject(db: MigrationDb) {
  psqlExec(db, `
INSERT INTO "User" (id, email, "passwordHash", "createdAt", "updatedAt")
VALUES ('user_orphan', 'orphan@example.test', 'hash', NOW(), NOW());

INSERT INTO "Workspace" (id, name, "createdAt", "updatedAt")
VALUES ('ws_orphan', 'No active project', NOW(), NOW());

INSERT INTO "Project" (id, "workspaceId", name, "archivedAt", "createdAt", "updatedAt")
VALUES ('proj_archived', 'ws_orphan', 'Archived only', '2022-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');

INSERT INTO "MediaAsset" (id, "workspaceId", "uploadedById", "originalName", "mimeType", "sizeBytes", "storageKey", "storageDriver", "createdAt")
VALUES
  ('media_orphan_1', 'ws_orphan', 'user_orphan', 'o1.png', 'image/png', 10, 'ws_orphan/o1', 'local', NOW()),
  ('media_orphan_2', 'ws_orphan', 'user_orphan', 'o2.png', 'image/png', 10, 'ws_orphan/o2', 'local', NOW());
`);
}

describe("project isolation migration backfill", () => {
  const dbs: MigrationDb[] = [];

  afterEach(() => {
    while (dbs.length > 0) {
      dropMigrationDatabase(dbs.pop()!);
    }
  });

  it("backfills every legacy row to the oldest active project per workspace", async () => {
    const db = await createMigrationDatabase("polka_iso_ok");
    dbs.push(db);
    applyMigrationsUntilIsolation(db);
    seedLegacyIsolationFixtures(db);

    const before = {
      media: Number(psqlQuery(db, 'SELECT count(*) FROM "MediaAsset"')),
      communities: Number(psqlQuery(db, 'SELECT count(*) FROM "VkWatchCommunity"')),
      credentials: Number(psqlQuery(db, 'SELECT count(*) FROM "VkWatchCredential"')),
    };
    expect(before).toEqual({ media: 9, communities: 10, credentials: 1 });

    psqlFile(db, ISOLATION_SQL);

    const after = {
      media: Number(psqlQuery(db, 'SELECT count(*) FROM "MediaAsset"')),
      communities: Number(psqlQuery(db, 'SELECT count(*) FROM "VkWatchCommunity"')),
      credentials: Number(psqlQuery(db, 'SELECT count(*) FROM "VkWatchCredential"')),
    };
    expect(after).toEqual(before);

    expect(
      Number(
        psqlQuery(
          db,
          `SELECT count(*) FROM "MediaAsset" WHERE "workspaceId" = 'ws_multi' AND "projectId" <> 'proj_multi_old'`,
        ),
      ),
    ).toBe(0);
    expect(
      Number(
        psqlQuery(
          db,
          `SELECT count(*) FROM "VkWatchCommunity" WHERE "workspaceId" = 'ws_multi' AND "projectId" <> 'proj_multi_old'`,
        ),
      ),
    ).toBe(0);
    expect(psqlQuery(db, `SELECT "projectId" FROM "VkWatchCredential" WHERE id = 'cred_multi'`)).toBe("proj_multi_old");

    expect(
      Number(psqlQuery(db, `SELECT count(*) FROM "MediaAsset" WHERE "workspaceId" = 'ws_a' AND "projectId" = 'proj_a'`)),
    ).toBe(2);
    expect(
      Number(psqlQuery(db, `SELECT count(*) FROM "MediaAsset" WHERE "workspaceId" = 'ws_b' AND "projectId" = 'proj_b'`)),
    ).toBe(2);

    expect(
      Number(
        psqlQuery(db, `SELECT count(*) FROM "MediaAsset" WHERE "projectId" IS NULL`),
      ),
    ).toBe(0);

    const fkMedia = Number(
      psqlQuery(
        db,
        `SELECT count(*) FROM information_schema.table_constraints WHERE constraint_name = 'MediaAsset_projectId_fkey'`,
      ),
    );
    expect(fkMedia).toBe(1);

    const uniqueComm = Number(
      psqlQuery(
        db,
        `SELECT count(*) FROM pg_indexes WHERE indexname = 'VkWatchCommunity_workspaceId_projectId_screenName_key'`,
      ),
    );
    expect(uniqueComm).toBe(1);
  }, 60_000);

  it("aborts before data loss when a workspace has legacy rows but no active project", async () => {
    const db = await createMigrationDatabase("polka_iso_fail");
    dbs.push(db);
    applyMigrationsUntilIsolation(db);
    seedWorkspaceWithoutActiveProject(db);

    const beforeMedia = Number(psqlQuery(db, 'SELECT count(*) FROM "MediaAsset"'));
    expect(beforeMedia).toBe(2);

    const result = psqlFile(db, ISOLATION_SQL, true);
    expect(result.ok).toBe(false);
    expect(result.stderr).toMatch(/no active project/i);

    expect(Number(psqlQuery(db, 'SELECT count(*) FROM "MediaAsset"'))).toBe(beforeMedia);

    const hasProjectColumn = psqlQuery(
      db,
      `SELECT count(*) FROM information_schema.columns WHERE table_name = 'MediaAsset' AND column_name = 'projectId'`,
    );
    expect(Number(hasProjectColumn)).toBe(0);
  }, 60_000);
});