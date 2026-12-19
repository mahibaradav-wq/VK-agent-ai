import { execFileSync } from "node:child_process";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";

export function refuseInheritedLibpq(env: NodeJS.ProcessEnv) {
  for (const key of Object.keys(env)) {
    if (key.startsWith("PG")) {
      throw new Error(`Migration test refuses inherited libpq environment (${key}).`);
    }
  }
}

export async function assertLocalMaintenanceUrl(raw: string) {
  if (!raw) {
    throw new Error("DATABASE_URL не задан.");
  }
  if (raw.includes("?") || raw.includes("#")) {
    throw new Error("DATABASE_URL must not include query parameters.");
  }
  const source = new URL(raw);
  if (source.protocol !== "postgresql:" && source.protocol !== "postgres:") {
    throw new Error("DATABASE_URL scheme is not allowed.");
  }
  const host = source.hostname;
  const port = source.port || "5432";
  const user = decodeURIComponent(source.username);
  const database = source.pathname.replace(/^\//, "");
  if (port !== "5432") {
    throw new Error("DATABASE_URL port is not allowed.");
  }
  if (user !== "polka") {
    throw new Error("DATABASE_URL user is not allowed.");
  }
  if (database !== "postgres" && database !== "polka_social") {
    throw new Error("DATABASE_URL database is not a local maintenance database.");
  }
  if (isIP(host)) {
    if (host !== "127.0.0.1" && host !== "::1" && !host.startsWith("127.")) {
      throw new Error("DATABASE_URL host is not a loopback address.");
    }
  } else if (host === "localhost" || host === "postgres") {
    const results = await lookup(host, { all: true });
    for (const entry of results) {
      const ip = entry.address;
      if (ip !== "127.0.0.1" && ip !== "::1" && !ip.startsWith("127.")) {
        throw new Error("DATABASE_URL host does not resolve only to loopback.");
      }
    }
  } else {
    throw new Error("DATABASE_URL host is not on the isolated allowlist.");
  }
  return source;
}

export type MigrationDb = {
  source: URL;
  dbName: string;
  migrateUrl: string;
  sqlArgs: string[];
  password: string;
  env: NodeJS.ProcessEnv;
};

export async function createMigrationDatabase(prefix: string): Promise<MigrationDb> {
  refuseInheritedLibpq(process.env);
  const source = await assertLocalMaintenanceUrl(process.env.DATABASE_URL ?? "");
  const password = decodeURIComponent(source.password);
  const dbName = `${prefix}_${Date.now()}`;
  const next = new URL(source.toString());
  next.pathname = `/${dbName}`;
  const migrateUrl = next.toString();
  const sqlArgs = ["-h", source.hostname, "-p", source.port || "5432", "-U", decodeURIComponent(source.username)];
  const maintenanceDb = source.pathname.replace(/^\//, "") || "postgres";
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    NODE_ENV: process.env.NODE_ENV,
    PGPASSWORD: password,
    DATABASE_URL: migrateUrl,
    npm_config_cache: process.env.npm_config_cache,
    NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE,
  };
  execFileSync("psql", [...sqlArgs, "-d", maintenanceDb, "-c", `CREATE DATABASE ${dbName}`], {
    env,
    stdio: "pipe",
  });
  return { source, dbName, migrateUrl, sqlArgs, password, env };
}

export function dropMigrationDatabase(db: MigrationDb) {
  try {
    const maintenanceDb = db.source.pathname.replace(/^\//, "") || "postgres";
    execFileSync("psql", [...db.sqlArgs, "-d", maintenanceDb, "-c", `DROP DATABASE IF EXISTS ${db.dbName}`], {
      env: { ...db.env, PGPASSWORD: db.password },
      stdio: "pipe",
    });
  } catch {
    // ignore cleanup failures
  }
}

export function psqlQuery(db: MigrationDb, sql: string): string {
  return execFileSync("psql", [...db.sqlArgs, "-d", db.dbName, "-Atc", sql], {
    env: db.env,
    encoding: "utf8",
  }).trim();
}

export function psqlExec(db: MigrationDb, sql: string, allowFailure = false): { ok: boolean; stderr: string } {
  try {
    execFileSync("psql", [...db.sqlArgs, "-d", db.dbName, "-v", "ON_ERROR_STOP=1", "-c", sql], {
      env: db.env,
      stdio: "pipe",
    });
    return { ok: true, stderr: "" };
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error ? String((error as { stderr: Buffer }).stderr) : "";
    if (allowFailure) {
      return { ok: false, stderr };
    }
    throw error;
  }
}

export function psqlFile(db: MigrationDb, filePath: string, allowFailure = false): { ok: boolean; stderr: string } {
  try {
    execFileSync("psql", [...db.sqlArgs, "-d", db.dbName, "-v", "ON_ERROR_STOP=1", "-f", filePath], {
      env: db.env,
      stdio: "pipe",
    });
    return { ok: true, stderr: "" };
  } catch (error) {
    const stderr =
      error && typeof error === "object" && "stderr" in error ? String((error as { stderr: Buffer }).stderr) : "";
    if (allowFailure) {
      return { ok: false, stderr };
    }
    throw error;
  }
}