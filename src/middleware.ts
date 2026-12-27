import { getToken } from "next-auth/jwt";
import { NextResponse, type NextRequest } from "next/server";

import { contentSecurityPolicy, createCspNonce } from "@/server/security/csp";

const DEFAULT_SESSION_CHECK_TIMEOUT_MS = 3_000;

function sessionCheckTimeoutMs() {
  const parsed = Number(process.env.SESSION_CHECK_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_SESSION_CHECK_TIMEOUT_MS;
}

/**
 * The session cookie is forwarded to this origin, so it must never be derived
 * from the (client-controlled) Host header. Defaults to the local server port.
 */
function sessionCheckOrigin() {
  const configured = process.env.SESSION_CHECK_ORIGIN?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  return `http://127.0.0.1:${process.env.PORT || "3000"}`;
}

function applyCsp(request: NextRequest, response: NextResponse, nonce: string) {
  const csp = contentSecurityPolicy(nonce);
  response.headers.set("Content-Security-Policy", csp);
  response.headers.set("x-nonce", nonce);
  return response;
}

function nextWithCsp(request: NextRequest, nonce: string) {
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set("Content-Security-Policy", contentSecurityPolicy(nonce));
  return applyCsp(
    request,
    NextResponse.next({
      request: { headers: requestHeaders },
    }),
    nonce,
  );
}

/**
 * Edge middleware: CSP nonce on every document, then session checks for /app and /admin.
 * JWT is decoded locally, then sessionVersion is confirmed via the Node session-check route.
 * Fail closed if the check cannot run (no weaker auth on Edge).
 */
export async function middleware(request: NextRequest) {
  const nonce = createCspNonce();
  const path = request.nextUrl.pathname;
  const needsAuth = path.startsWith("/app") || path.startsWith("/admin");
  if (!needsAuth) {
    return nextWithCsp(request, nonce);
  }

  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    return applyCsp(request, NextResponse.redirect(new URL("/login", request.url)), nonce);
  }

  const token = await getToken({
    req: request,
    secret,
  });

  if (!token?.sub) {
    const login = new URL("/login", request.url);
    login.searchParams.set("callbackUrl", path);
    return applyCsp(request, NextResponse.redirect(login), nonce);
  }

  const checkUrl = new URL("/api/auth/session-check", sessionCheckOrigin());
  let valid = false;
  try {
    const response = await fetch(checkUrl, {
      headers: {
        cookie: request.headers.get("cookie") ?? "",
      },
      cache: "no-store",
      signal: AbortSignal.timeout(sessionCheckTimeoutMs()),
    });
    if (response.ok) {
      const body = (await response.json()) as { valid?: unknown };
      valid = body.valid === true;
    }
  } catch {
    valid = false;
  }

  if (!valid) {
    const login = new URL("/login", request.url);
    login.searchParams.set("session", "expired");
    return applyCsp(request, NextResponse.redirect(login), nonce);
  }

  return nextWithCsp(request, nonce);
}

export const config = {
  matcher: ["/((?!api/|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)"],
};
