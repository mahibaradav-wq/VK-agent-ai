export type EnvMap = Record<string, string | undefined>;

export type AcceptanceEnvReport = {
  ok: boolean;
  errors: string[];
  warnings: string[];
  databaseHost: string | null;
  databaseName: string | null;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
const ALLOWED_DATABASES = new Set(["polka_social", "polka_test", "polka_acceptance"]);
const PRODUCTION_HOST_MARKERS = [
  "amazonaws.com",
  "rds.amazonaws.com",
  "neon.tech",
  "supabase.co",
  "supabase.com",
  "timeweb",
  "cloud.google.com",
  "azure.com",
  "digitalocean.com",
  "elephantsql.com",
  "railway.app",
  "render.com",
  "heroku",
];

function read(env: EnvMap, key: string) {
  return env[key]?.trim() ?? "";
}

function isTruthy(value: string) {
  return value === "true" || value === "1" || value === "yes";
}

function parseUrl(raw: string, label: string, errors: string[]) {
  try {
    return new URL(raw);
  } catch {
    errors.push(`${label} is not a valid URL.`);
    return null;
  }
}

function hostLooksProduction(host: string) {
  const lowered = host.toLowerCase();
  return PRODUCTION_HOST_MARKERS.some((marker) => lowered.includes(marker));
}

export function inspectAcceptanceEnvironment(env: EnvMap = process.env): AcceptanceEnvReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  let databaseHost: string | null = null;
  let databaseName: string | null = null;

  if (read(env, "NODE_ENV") === "production") {
    errors.push("NODE_ENV=production is not allowed for acceptance testing.");
  }
  if (read(env, "POLKA_REQUIRE_PROD_SECRETS") === "1") {
    errors.push("POLKA_REQUIRE_PROD_SECRETS=1 indicates a production cabinet.");
  }
  if (isTruthy(read(env, "SOCIAL_PUBLISH_LIVE"))) {
    errors.push("SOCIAL_PUBLISH_LIVE must stay off during acceptance testing.");
  }
  if (isTruthy(read(env, "AI_LIVE_ENABLED"))) {
    errors.push("AI_LIVE_ENABLED must stay off during acceptance testing.");
  }
  if (read(env, "AI_API_KEY")) {
    errors.push("AI_API_KEY is set. Acceptance tests must not use paid AI credentials.");
  }
  if (read(env, "EMAIL_API_KEY")) {
    errors.push("EMAIL_API_KEY is set. Acceptance tests must use the local mailbox only.");
  }

  const databaseUrl = read(env, "DATABASE_URL");
  if (!databaseUrl) {
    errors.push("DATABASE_URL is required.");
  } else {
    const parsed = parseUrl(databaseUrl, "DATABASE_URL", errors);
    if (parsed) {
      databaseHost = parsed.hostname;
      databaseName = parsed.pathname.replace(/^\//, "");
      if (!LOCAL_HOSTS.has(parsed.hostname)) {
        errors.push(`DATABASE_URL host ${parsed.hostname} is not local.`);
      }
      if (hostLooksProduction(parsed.hostname) || hostLooksProduction(databaseUrl)) {
        errors.push("DATABASE_URL looks like a production endpoint.");
      }
      if ((parsed.port || "5432") !== "5432") {
        errors.push(`DATABASE_URL port ${parsed.port} is not the local test port 5432.`);
      }
      if (decodeURIComponent(parsed.username) !== "polka") {
        errors.push("DATABASE_URL user must be the local test user polka.");
      }
      if (!ALLOWED_DATABASES.has(databaseName)) {
        errors.push(`DATABASE_URL database ${databaseName} is not an allowed acceptance database.`);
      }
    }
  }

  const redisUrl = read(env, "REDIS_URL");
  if (redisUrl) {
    const parsed = parseUrl(redisUrl, "REDIS_URL", errors);
    if (parsed) {
      if (!LOCAL_HOSTS.has(parsed.hostname)) {
        errors.push(`REDIS_URL host ${parsed.hostname} is not local.`);
      }
      if (hostLooksProduction(parsed.hostname)) {
        errors.push("REDIS_URL looks like a production endpoint.");
      }
    }
  }

  const storageDriver = read(env, "STORAGE_DRIVER") || "local";
  if (storageDriver === "s3") {
    const endpoint = read(env, "S3_ENDPOINT");
    if (!endpoint) {
      errors.push("STORAGE_DRIVER=s3 requires a local S3_ENDPOINT for acceptance testing.");
    } else {
      const parsed = parseUrl(endpoint, "S3_ENDPOINT", errors);
      if (parsed && !LOCAL_HOSTS.has(parsed.hostname)) {
        errors.push(`S3_ENDPOINT host ${parsed.hostname} is not local.`);
      }
    }
    if (read(env, "S3_ACCESS_KEY") && !["polka", "minio", "test"].includes(read(env, "S3_ACCESS_KEY"))) {
      warnings.push("S3_ACCESS_KEY is not a known local test key.");
    }
  } else if (storageDriver !== "local") {
    errors.push(`STORAGE_DRIVER=${storageDriver} is not allowed for acceptance testing.`);
  }

  const localStorage = read(env, "LOCAL_STORAGE_DIR");
  if (localStorage.startsWith("/var/") || localStorage.includes("production")) {
    errors.push("LOCAL_STORAGE_DIR looks like production media storage.");
  }

  for (const key of ["AUTH_URL", "NEXT_PUBLIC_SITE_URL", "PLAYWRIGHT_BASE_URL"]) {
    const value = read(env, key);
    if (!value) {
      continue;
    }
    const parsed = parseUrl(value, key, errors);
    if (parsed && !LOCAL_HOSTS.has(parsed.hostname)) {
      errors.push(`${key} host ${parsed.hostname} is not local.`);
    }
  }

  if (read(env, "VK_ACCESS_TOKEN") || read(env, "TELEGRAM_BOT_TOKEN") || read(env, "VK_SERVICE_TOKEN")) {
    errors.push("Real social tokens must not be present in the acceptance environment.");
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    databaseHost,
    databaseName,
  };
}

export function assertAcceptanceEnvironment(env: EnvMap = process.env) {
  const report = inspectAcceptanceEnvironment(env);
  if (!report.ok) {
    throw new Error(`Acceptance environment refused:\n- ${report.errors.join("\n- ")}`);
  }
  return report;
}

export function assertSafeForDestructiveReset(env: EnvMap = process.env) {
  const report = assertAcceptanceEnvironment(env);
  if (!report.databaseName || !ALLOWED_DATABASES.has(report.databaseName)) {
    throw new Error("Refusing destructive reset: database is not an allowed acceptance database.");
  }
  if (!report.databaseHost || !LOCAL_HOSTS.has(report.databaseHost)) {
    throw new Error("Refusing destructive reset: database host is not local.");
  }
  return report;
}
