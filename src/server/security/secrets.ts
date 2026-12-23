export const SECRET_LEAK_RE =
  /AUTH_SECRET|TOKEN_ENCRYPTION_KEY|BILLING_WEBHOOK_SECRET|YOOKASSA_SECRET_KEY|EMAIL_API_KEY|sk-|whsec_|polka_dev_password|Bearer [A-Za-z0-9._-]{8,}/;

export function assertAuthSecret(secret = process.env.AUTH_SECRET) {
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_SECRET должен содержать минимум 32 символа.");
  }
  if (/replace-with|changeme|secret123/i.test(secret)) {
    throw new Error("AUTH_SECRET не должен оставаться значением-заглушкой.");
  }
}

export function assertProductionCabinetGuards() {
  assertAuthSecret();
  const token = process.env.TOKEN_ENCRYPTION_KEY?.trim() ?? "";
  const secret = process.env.AUTH_SECRET?.trim() ?? "";
  if (token.length < 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY обязателен в production и должен содержать минимум 32 символа.");
  }
  if (token === secret) {
    throw new Error("TOKEN_ENCRYPTION_KEY должен отличаться от AUTH_SECRET.");
  }
  if (process.env.AUTH_DEV_MAILBOX === "true") {
    throw new Error("AUTH_DEV_MAILBOX нельзя включать в production.");
  }
  if (process.env.AI_LIVE_ENABLED === "true") {
    const limit = Number(process.env.AI_MONTHLY_HARD_LIMIT);
    if (!Number.isInteger(limit) || limit < 1) {
      throw new Error("AI_LIVE_ENABLED=true требует AI_MONTHLY_HARD_LIMIT как целое ≥ 1.");
    }
  }
}

function databaseHost(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function databaseName(url: string) {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, ""));
  } catch {
    return "";
  }
}

// Isolated staging may keep the local mailbox, but it must not look like production
// and must not enable live publishing or paid AI.
export function assertStagingGuards(env: Record<string, string | undefined> = process.env) {
  assertAuthSecret(env.AUTH_SECRET);
  const token = env.TOKEN_ENCRYPTION_KEY?.trim() ?? "";
  const secret = env.AUTH_SECRET?.trim() ?? "";
  if (token.length < 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY обязателен на staging и должен содержать минимум 32 символа.");
  }
  if (token === secret) {
    throw new Error("TOKEN_ENCRYPTION_KEY должен отличаться от AUTH_SECRET.");
  }
  if (env.POLKA_STAGING !== "true") {
    throw new Error("Staging guards требуют POLKA_STAGING=true.");
  }
  if (env.SOCIAL_PUBLISH_LIVE === "true") {
    throw new Error("SOCIAL_PUBLISH_LIVE нельзя включать на staging.");
  }
  if (env.AI_LIVE_ENABLED === "true") {
    throw new Error("AI_LIVE_ENABLED нельзя включать на staging.");
  }
  const dbUrl = env.DATABASE_URL?.trim() ?? "";
  const host = databaseHost(dbUrl);
  const name = databaseName(dbUrl);
  if (host !== "postgres" && host !== "localhost" && host !== "127.0.0.1") {
    throw new Error("Staging DATABASE_URL должен указывать на локальный или compose PostgreSQL.");
  }
  if (name !== "polka_staging") {
    throw new Error("Staging DATABASE_URL должен использовать базу polka_staging.");
  }
  const publicHosts = [env.AUTH_URL, env.NEXT_PUBLIC_SITE_URL, env.SITE_DOMAIN]
    .map((value) => value?.trim() ?? "")
    .join(" ");
  if (publicHosts.includes("24dom-po-polochkam.ru") || publicHosts.includes("24dom-po-polockam.ru")) {
    throw new Error("Staging не должен использовать production-домен POLKA.");
  }
}

export function assertNoSecretLeak(text: string, label = "response") {
  if (SECRET_LEAK_RE.test(text)) {
    throw new Error(`${label} содержит секрет или шаблон секрета.`);
  }
}

export function redactDiagnosticSecrets(raw: string): string {
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s@]+@/gi, "postgresql://[REDACTED]@")
    .replace(/rediss?:\/\/[^\s@]+@/gi, "redis://[REDACTED]@")
    .replace(/https?:\/\/[^\s@]+\/bot\d+:[A-Za-z0-9_-]{20,}/gi, "https://api.telegram.org/bot[REDACTED]")
    .replace(/\bbot\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "bot[REDACTED_BOT_TOKEN]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/g, "sk-[REDACTED]")
    .replace(/\bwhsec_[A-Za-z0-9._-]{4,}\b/g, "whsec_[REDACTED]")
    .replace(/\bvk[12]\.[a-zA-Z0-9._-]{8,}\b/g, "vk.[REDACTED]")
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, "[REDACTED_BOT_TOKEN]")
    .replace(/polka_dev_password/g, "[REDACTED]")
    .replace(
      /(AUTH_SECRET|TOKEN_ENCRYPTION_KEY|BILLING_WEBHOOK_SECRET|YOOKASSA_SECRET_KEY|EMAIL_API_KEY|REDIS_URL|DATABASE_URL)\s*[=:]\s*\S+/gi,
      "$1=[REDACTED]",
    );
}
