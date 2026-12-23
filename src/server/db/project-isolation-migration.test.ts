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
import {
  assertDatabaseResponsive,
  assertIsolationPersistenceUnchanged,
  captureIsolationPersistence,
  ISOLATION_TABLES,
  type IsolationTable,
} from "./migration-persistence-snapshot";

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

function seedArchivedWorkspaceUser(db: MigrationDb, userId: string, workspaceId: string) {
  psqlExec(
    db,
    `
INSERT INTO "User" (id, email, "passwordHash", "createdAt", "updatedAt")
VALUES ('${userId}', '${userId}@example.test', 'hash', NOW(), NOW())
ON CONFLICT DO NOTHING;

INSERT INTO "Workspace" (id, name, "createdAt", "updatedAt")
VALUES ('${workspaceId}', 'Orphan ${workspaceId}', NOW(), NOW())
ON CONFLICT DO NOTHING;

INSERT INTO "Project" (id, "workspaceId", name, "archivedAt", "createdAt", "updatedAt")
VALUES ('proj_archived_${workspaceId}', '${workspaceId}', 'Archived only', '2022-01-01T00:00:00Z', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z')
ON CONFLICT DO NOTHING;
`,
  );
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

function seedOrphanMediaAsset(db: MigrationDb) {
  seedArchivedWorkspaceUser(db, "user_orphan_media", "ws_orphan_media");
  psqlExec(db, `
INSERT INTO "MediaAsset" (id, "workspaceId", "uploadedById", "originalName", "mimeType", "sizeBytes", "storageKey", "storageDriver", "createdAt")
VALUES
  ('media_orphan_1', 'ws_orphan_media', 'user_orphan_media', 'o1.png', 'image/png', 10, 'ws_orphan_media/o1', 'local', NOW()),
  ('media_orphan_2', 'ws_orphan_media', 'user_orphan_media', 'o2.png', 'image/png', 10, 'ws_orphan_media/o2', 'local', NOW());
`);
}

function seedOrphanVkWatchCredential(db: MigrationDb) {
  seedArchivedWorkspaceUser(db, "user_orphan_cred", "ws_orphan_cred");
  psqlExec(db, `
INSERT INTO "VkWatchCredential" (id, "workspaceId", "encryptedToken", "connectedById", "createdAt", "updatedAt")
VALUES ('cred_orphan', 'ws_orphan_cred', 'enc', 'user_orphan_cred', NOW(), NOW());
`);
}

function seedOrphanVkWatchCommunity(db: MigrationDb) {
  seedArchivedWorkspaceUser(db, "user_orphan_comm", "ws_orphan_comm");
  psqlExec(db, `
INSERT INTO "VkWatchCommunity" (id, "workspaceId", source, "screenName", "displayName", "createdAt", "updatedAt")
VALUES ('comm_orphan_1', 'ws_orphan_comm', 'vk', 'orphan_screen', 'Orphan community', NOW(), NOW());
`);
}

function countTable(db: MigrationDb, table: IsolationTable): number {
  return Number(psqlQuery(db, `SELECT count(*) FROM "${table}"`));
}

function projectIdColumnExists(db: MigrationDb, table: IsolationTable): boolean {
  return (
    Number(
      psqlQuery(
        db,
        `SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' AND column_name = 'projectId'`,
      ),
    ) > 0
  );
}

function assertNoIsolationSchemaChanges(db: MigrationDb) {
  for (const table of ISOLATION_TABLES) {
    expect(projectIdColumnExists(db, table)).toBe(false);
  }
}

function assertPreflightAbort(
  db: MigrationDb,
  options: {
    table: IsolationTable;
    errorPattern: RegExp;
    before: ReturnType<typeof captureIsolationPersistence>;
  },
) {
  const result = psqlFile(db, ISOLATION_SQL, true);
  expect(result.ok).toBe(false);
  expect(result.stderr).toMatch(options.errorPattern);
  expect(result.stderr).toMatch(/project_isolation_migration/i);

  const after = captureIsolationPersistence(db);
  assertIsolationPersistenceUnchanged(options.before, after);

  for (const table of ISOLATION_TABLES) {
    expect(countTable(db, table)).toBe(JSON.parse(options.before.rows[table]).length);
  }
  assertNoIsolationSchemaChanges(db);
  assertDatabaseResponsive(db);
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
      MediaAsset: countTable(db, "MediaAsset"),
      VkWatchCommunity: countTable(db, "VkWatchCommunity"),
      VkWatchCredential: countTable(db, "VkWatchCredential"),
    };
    expect(before.MediaAsset).toBe(9);
    expect(before.VkWatchCommunity).toBe(10);
    expect(before.VkWatchCredential).toBe(1);

    psqlFile(db, ISOLATION_SQL);

    const after = {
      MediaAsset: countTable(db, "MediaAsset"),
      VkWatchCommunity: countTable(db, "VkWatchCommunity"),
      VkWatchCredential: countTable(db, "VkWatchCredential"),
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

    expect(Number(psqlQuery(db, `SELECT count(*) FROM "MediaAsset" WHERE "projectId" IS NULL`))).toBe(0);

    expect(
      Number(
        psqlQuery(
          db,
          `SELECT count(*) FROM information_schema.table_constraints WHERE constraint_name = 'MediaAsset_projectId_fkey'`,
        ),
      ),
    ).toBe(1);

    expect(
      Number(
        psqlQuery(
          db,
          `SELECT count(*) FROM pg_indexes WHERE indexname = 'VkWatchCommunity_workspaceId_projectId_screenName_key'`,
        ),
      ),
    ).toBe(1);

    for (const fk of ["MediaAsset_projectId_fkey", "VkWatchCredential_projectId_fkey", "VkWatchCommunity_projectId_fkey"]) {
      expect(psqlQuery(db, `SELECT confdeltype::text FROM pg_constraint WHERE conname = '${fk}'`)).toBe("c");
    }
  }, 60_000);

  it("preflight aborts when MediaAsset exists in a workspace without an active project", async () => {
    const db = await createMigrationDatabase("polka_iso_fail_media");
    dbs.push(db);
    applyMigrationsUntilIsolation(db);
    seedOrphanMediaAsset(db);

    const before = captureIsolationPersistence(db);
    expect(JSON.parse(before.rows.MediaAsset)).toHaveLength(2);

    assertPreflightAbort(db, {
      table: "MediaAsset",
      errorPattern: /MediaAsset exists for a workspace with no active project/i,
      before,
    });
  }, 60_000);

  it("preflight aborts when VkWatchCredential exists in a workspace without an active project", async () => {
    const db = await createMigrationDatabase("polka_iso_fail_cred");
    dbs.push(db);
    applyMigrationsUntilIsolation(db);
    seedOrphanVkWatchCredential(db);

    const before = captureIsolationPersistence(db);
    expect(JSON.parse(before.rows.VkWatchCredential)).toHaveLength(1);

    assertPreflightAbort(db, {
      table: "VkWatchCredential",
      errorPattern: /VkWatchCredential exists for a workspace with no active project/i,
      before,
    });
  }, 60_000);

  it("preflight aborts when VkWatchCommunity exists in a workspace without an active project", async () => {
    const db = await createMigrationDatabase("polka_iso_fail_comm");
    dbs.push(db);
    applyMigrationsUntilIsolation(db);
    seedOrphanVkWatchCommunity(db);

    const before = captureIsolationPersistence(db);
    expect(JSON.parse(before.rows.VkWatchCommunity)).toHaveLength(1);

    assertPreflightAbort(db, {
      table: "VkWatchCommunity",
      errorPattern: /VkWatchCommunity exists for a workspace with no active project/i,
      before,
    });
  }, 60_000);
});