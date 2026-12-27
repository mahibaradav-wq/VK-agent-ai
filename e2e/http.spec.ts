import { expect, test } from "@playwright/test";

import { SECRET_LEAK_RE } from "../src/server/security/secrets";

test("public pages and health do not leak secrets", async ({ request }) => {
  for (const path of ["/", "/login", "/register", "/pricing", "/features", "/api/health", "/api/live", "/api/ready", "/api/integrations"]) {
    const response = await request.get(path);
    expect(response.ok(), path).toBeTruthy();
    const body = await response.text();
    expect(body, path).not.toMatch(SECRET_LEAK_RE);
  }
});

test("health reports the database without env values", async ({ request }) => {
  const response = await request.get("/api/health");
  expect(response.status()).toBe(200);
  const payload = (await response.json()) as { ok: boolean; db: string; storage: string };
  expect(payload).toEqual({ ok: true, db: "up", storage: "up" });
});

test("liveness stays separate from readiness and integrations", async ({ request }) => {
  const live = await request.get("/api/live");
  expect(live.status()).toBe(200);
  expect(await live.json()).toEqual({ ok: true, live: true });

  const ready = await request.get("/api/ready");
  expect(ready.status()).toBe(200);
  const readyBody = (await ready.json()) as { ok: boolean; db: string; storage: string; redis: string; worker: string };
  expect(readyBody.ok).toBe(true);
  expect(readyBody.db).toBe("up");
  expect(readyBody.storage).toBe("up");

  const integrations = await request.get("/api/integrations");
  expect(integrations.status()).toBe(200);
  const integrationBody = (await integrations.json()) as { ok: boolean; integrations: { socialPublishLive: boolean } };
  expect(integrationBody.ok).toBe(true);
  expect(integrationBody.integrations.socialPublishLive).toBe(false);
});

test("security headers are present on the login page", async ({ request }) => {
  const response = await request.get("/login");
  expect(response.headers()["x-frame-options"]).toBe("DENY");
  expect(response.headers()["x-content-type-options"]).toBe("nosniff");
  const csp = response.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("nonce-");
  expect(csp).not.toContain("unsafe-inline");
});

test("protected routes redirect anonymous users to login", async ({ request }) => {
  for (const path of ["/app", "/admin"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect([302, 307, 308], path).toContain(response.status());
    expect(response.headers().location ?? "", path).toMatch(/login/);
  }
});

test("robots disallows private surfaces", async ({ request }) => {
  const body = await (await request.get("/robots.txt")).text();
  expect(body).toContain("Disallow: /app");
  expect(body).toContain("Disallow: /admin");
  expect(body).toContain("Disallow: /dev");
});

test("commercial billing routes are gone", async ({ request }) => {
  for (const path of ["/api/subscription", "/api/webhooks/billing"]) {
    for (const method of ["get", "post"] as const) {
      const response = await request[method](path);
      expect(response.status(), `${method} ${path}`).toBe(410);
      expect(await response.json()).toMatchObject({ ok: false });
    }
  }
});
