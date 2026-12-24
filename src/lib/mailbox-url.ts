const MAIL_PATHS = ["/verify-email", "/reset-password", "/accept-invite"];

export const AUTOMATED_MAILBOX_DOMAIN = "example.test";

export function isAutomatedMailboxAddress(email?: string | null) {
  const value = email?.trim().toLowerCase() ?? "";
  return value.endsWith(`@${AUTOMATED_MAILBOX_DOMAIN}`);
}

function safeMailboxPath(path: string) {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\") || path.includes("://")) {
    return "";
  }
  return path;
}

export function mailboxActionUrl(raw?: string | null) {
  if (!raw?.trim()) {
    return "";
  }
  const value = raw.trim();
  if (value.startsWith("/")) {
    return safeMailboxPath(value);
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    return safeMailboxPath(`${parsed.pathname}${parsed.search}${parsed.hash}`);
  } catch {
    const match = MAIL_PATHS.find((path) => value.includes(path));
    if (!match) {
      return "";
    }
    const fromPath = value.slice(value.indexOf(match));
    return safeMailboxPath(fromPath.startsWith("/") ? fromPath : `/${fromPath}`);
  }
}

export function mailboxToken(raw?: string | null) {
  const href = mailboxActionUrl(raw);
  if (!href) {
    return "";
  }
  try {
    return new URL(href, "http://mailbox.local").searchParams.get("token") ?? "";
  } catch {
    return "";
  }
}
