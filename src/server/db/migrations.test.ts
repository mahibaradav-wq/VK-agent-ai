import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertLocalMaintenanceUrl,
  createMigrationDatabase,
  dropMigrationDatabase,
  refuseInheritedLibpq,
  psqlQuery,
} from "./migration-test-harness";

describe("prisma migrations", () => {
  let dbName = "";
  let sqlArgs: string[] = [];
  let password = "";
  let env: NodeJS.ProcessEnv = process.env;
  let source: URL | undefined;

  afterAll(() => {
    if (!dbName || !source) {
      return;
    }
    dropMigrationDatabase({
      source,
      dbName,
      migrateUrl: "",
      sqlArgs,
      password,
      env: { ...env, PGPASSWORD: password },
    });
  });

  it("applies every committed migration to a clean database", async () => {
    refuseInheritedLibpq(process.env);
    source = await assertLocalMaintenanceUrl(process.env.DATABASE_URL ?? "");
    const db = await createMigrationDatabase("polka_migrate");
    dbName = db.dbName;
    sqlArgs = db.sqlArgs;
    password = db.password;
    env = db.env;

    const expected = readdirSync("prisma/migrations").filter((name) => name !== "migration_lock.toml");

    execFileSync("npx", ["prisma", "validate"], { env: db.env, stdio: "pipe" });
    execFileSync("npx", ["prisma", "migrate", "deploy"], { env: db.env, stdio: "pipe" });
    execFileSync("npx", ["prisma", "migrate", "deploy"], { env: db.env, stdio: "pipe" });

    const applied = Number(psqlQuery(db, 'SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL'));
    expect(applied).toBe(expected.length);
    expect(expected.length).toBeGreaterThan(0);

    const counts = psqlQuery(
      db,
      [
        "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE';",
        "SELECT count(*) FROM information_schema.table_constraints WHERE table_schema='public' AND constraint_type='FOREIGN KEY';",
        "SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND indexdef LIKE 'CREATE UNIQUE INDEX%';",
        "SELECT count(*) FROM pg_indexes WHERE schemaname='public';",
      ].join(" "),
    )
      .split(/\s+/)
      .map(Number);

    expect(counts[0]).toBeGreaterThanOrEqual(41);
    expect(counts[1]).toBeGreaterThanOrEqual(71);
    expect(counts[2]).toBeGreaterThanOrEqual(70);
    expect(counts[3]).toBeGreaterThanOrEqual(98);

    execFileSync(
      "npx",
      [
        "prisma",
        "migrate",
        "diff",
        "--from-schema-datasource",
        "prisma/schema.prisma",
        "--to-schema-datamodel",
        "prisma/schema.prisma",
        "--exit-code",
      ],
      { env: db.env, stdio: "pipe" },
    );
  }, 30_000);
});