import { expect, test, type Page } from "@playwright/test";

import { prisma } from "../src/server/db/prisma";
import { registerVerifyAndLogin } from "./helpers";
import {
  captureServerActionRequest,
  cookieHeaderFrom,
  expectActionBodyRejects,
  postServerAction,
  remixServerActionBody,
} from "./server-action-helpers";
import { seedManualResendPost } from "./manual-resend-seed";

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForURL(/\/app/, { timeout: 15_000 });
}

async function captureAuthorizeManualResendAction(page: Page) {
  const seed = await seedManualResendPost(`cap-auth-${Date.now()}`);
  await login(page, seed.ownerEmail, seed.ownerPassword);
  await page.goto(`/app/posts/${seed.postId}`);
  await page.getByRole("button", { name: /разрешить повтор/i }).click();
  const captured = await captureServerActionRequest(page, async () => {
    await page.getByLabel(/публикации там нет/i).check();
    await page.getByLabel(/риск дубликата/i).check();
    await page.getByRole("button", { name: "Подтвердить разрешение" }).click();
  });
  return { ...captured, seed };
}

async function captureEnqueuePostAction(page: Page, fixture: Awaited<ReturnType<typeof seedManualResendPost>>) {
  await login(page, fixture.ownerEmail, fixture.ownerPassword);
  await page.goto(`/app/posts/${fixture.postId}`);
  await page.getByRole("button", { name: /разрешить повтор/i }).click();
  await page.getByLabel(/публикации там нет/i).check();
  await page.getByLabel(/риск дубликата/i).check();
  await page.getByRole("button", { name: "Подтвердить разрешение" }).click();
  await expect(page.getByText(/повтор разрешён/i)).toBeVisible({ timeout: 15_000 });
  return captureServerActionRequest(page, async () => {
    await page.getByRole("button", { name: /поставить в очередь/i }).click();
  });
}

function authorizeFields(fixture: Awaited<ReturnType<typeof seedManualResendPost>>) {
  return {
    workspaceId: fixture.workspaceId,
    postId: fixture.postId,
    targetId: fixture.targetId,
    publishAttemptId: fixture.attemptId,
    checkedPlatformAbsence: "1",
    acknowledgeDuplicateRisk: "1",
  };
}

test.describe("manual resend Server Actions over HTTP (P2.3.2)", () => {
  test("Editor HTTP enqueue after Owner authorize is allowed and idempotent", async ({ page, request }) => {
    const fixture = await seedManualResendPost("e2e-sa-editor-enq");
    const captured = await captureEnqueuePostAction(page, fixture);
    await expect(page.getByText("Задача поставлена в очередь", { exact: false })).toBeVisible();

    const editorCtx = await page.context().browser()!.newContext();
    const editorPage = await editorCtx.newPage();
    await login(editorPage, fixture.editorEmail, fixture.editorPassword);
    await editorCtx.addCookies([
      { name: "polka-workspace-id", value: fixture.workspaceId, url: "http://127.0.0.1:3000" },
    ]);

    const jobsBefore = await prisma.publishJob.count({ where: { postId: fixture.postId } });
    const retry = await postServerAction(request, {
      url: captured.url,
      cookieHeader: await cookieHeaderFrom(editorPage),
      postData: captured.postData,
      extraHeaders: captured.replayHeaders,
    });
    expect(retry.status()).toBe(200);
    expect(await prisma.publishJob.count({ where: { postId: fixture.postId } })).toBe(jobsBefore);
    await editorCtx.close();
  });

  test("Editor HTTP authorizeManualResend is rejected and leaves DB unchanged", async ({ page, request }) => {
    const captured = await captureAuthorizeManualResendAction(page);
    const fixture = await seedManualResendPost("e2e-sa-editor-auth");
    const editorCtx = await page.context().browser()!.newContext();
    const editorPage = await editorCtx.newPage();
    await login(editorPage, fixture.editorEmail, fixture.editorPassword);
    await editorCtx.addCookies([
      { name: "polka-workspace-id", value: fixture.workspaceId, url: "http://127.0.0.1:3000" },
    ]);
    await editorPage.goto(`/app/posts/${fixture.postId}`);
    const auditBefore = await fixture.auditCount();
    const body = remixServerActionBody(captured.postData, captured.replayHeaders, authorizeFields(fixture), {
      [captured.seed.workspaceId]: fixture.workspaceId,
      [captured.seed.postId]: fixture.postId,
      [captured.seed.targetId]: fixture.targetId,
      [captured.seed.attemptId]: fixture.attemptId,
    });
    const response = await postServerAction(request, {
      url: `/app/posts/${fixture.postId}`,
      cookieHeader: await cookieHeaderFrom(editorPage),
      postData: body,
      extraHeaders: {
        ...captured.replayHeaders,
        referer: `http://127.0.0.1:3000/app/posts/${fixture.postId}`,
      },
    });
    await expectActionBodyRejects(response, /Owner|Admin|Разрешить повтор/i);
    expect(await fixture.auditCount()).toBe(auditBefore);
    expect((await fixture.readTarget()).lastError ?? "").not.toMatch(/manual_resend_pending/);
    await editorCtx.close();
  });

  test("Anonymous HTTP authorize receives auth failure", async ({ page, request }) => {
    const captured = await captureAuthorizeManualResendAction(page);
    const fixture = await seedManualResendPost("e2e-sa-anon");
    const body = remixServerActionBody(captured.postData, captured.replayHeaders, authorizeFields(fixture), {
      [captured.seed.workspaceId]: fixture.workspaceId,
      [captured.seed.postId]: fixture.postId,
      [captured.seed.targetId]: fixture.targetId,
      [captured.seed.attemptId]: fixture.attemptId,
    });
    const response = await postServerAction(request, {
      url: `/app/posts/${fixture.postId}`,
      cookieHeader: "",
      postData: body,
      extraHeaders: {
        ...captured.replayHeaders,
        referer: `http://127.0.0.1:3000/app/posts/${fixture.postId}`,
      },
    });
    const text = await response.text();
    expect(text).not.toMatch(/"status":"success"/);
    const session = await request.get("/api/auth/session-check");
    expect(session.status()).toBe(401);
    expect(await fixture.auditCount()).toBe(0);
    expect((await fixture.readTarget()).lastError ?? "").not.toMatch(/manual_resend_pending/);
  });

  test("Stale session HTTP authorize is rejected", async ({ browser, request }) => {
    const ownerCtx = await browser.newContext();
    const ownerPage = await ownerCtx.newPage();
    const captured = await captureAuthorizeManualResendAction(ownerPage);
    const staleCookies = await cookieHeaderFrom(ownerPage);
    await ownerCtx.close();

    const fixture = await seedManualResendPost("e2e-sa-stale");
    await prisma.user.update({
      where: { id: captured.seed.ownerId },
      data: { sessionVersion: { increment: 1 } },
    });
    const body = remixServerActionBody(captured.postData, captured.replayHeaders, authorizeFields(fixture), {
      [captured.seed.workspaceId]: fixture.workspaceId,
      [captured.seed.postId]: fixture.postId,
      [captured.seed.targetId]: fixture.targetId,
      [captured.seed.attemptId]: fixture.attemptId,
    });
    const response = await postServerAction(request, {
      url: `/app/posts/${fixture.postId}`,
      cookieHeader: staleCookies,
      postData: body,
      extraHeaders: {
        ...captured.replayHeaders,
        referer: `http://127.0.0.1:3000/app/posts/${fixture.postId}`,
      },
    });
    const text = await response.text();
    expect(text).not.toMatch(/"status":"success"/);
    const session = await request.get("/api/auth/session-check", { headers: { cookie: staleCookies } });
    expect([401, 403]).toContain(session.status());
    expect(await fixture.auditCount()).toBe(0);
    expect((await fixture.readTarget()).lastError ?? "").not.toMatch(/manual_resend_pending/);
  });

  test("Foreign workspace user cannot authorize via HTTP", async ({ browser, request }) => {
    const ownerCtx = await browser.newContext();
    const ownerPage = await ownerCtx.newPage();
    const { seed: _captureSeed, ...captured } = await captureAuthorizeManualResendAction(ownerPage);
    await ownerCtx.close();

    const outsiderCtx = await browser.newContext();
    const outsiderPage = await outsiderCtx.newPage();
    await registerVerifyAndLogin(outsiderPage, "e2e-sa-outsider");

    const fixture = await seedManualResendPost("e2e-sa-foreign");
    const body = remixServerActionBody(captured.postData, captured.replayHeaders, authorizeFields(fixture));
    const response = await postServerAction(request, {
      url: `/app/posts/${fixture.postId}`,
      cookieHeader: await cookieHeaderFrom(outsiderPage),
      postData: body,
      extraHeaders: captured.replayHeaders,
    });
    await expectActionBodyRejects(response, /не найден|доступ|пространств|прав|авторизац/i);
    expect(await fixture.auditCount()).toBe(0);
    await outsiderCtx.close();
  });

  test("Tampered publishAttemptId does not authorize wrong attempt", async ({ page, request }) => {
    const { seed: _captureSeed, ...captured } = await captureAuthorizeManualResendAction(page);
    const fixture = await seedManualResendPost("e2e-sa-tamper");
    await login(page, fixture.ownerEmail, fixture.ownerPassword);
    const tampered = remixServerActionBody(captured.postData, captured.replayHeaders, {
      ...authorizeFields(fixture),
      publishAttemptId: "00000000-0000-0000-0000-000000000099",
    });
    const response = await postServerAction(request, {
      url: `/app/posts/${fixture.postId}`,
      cookieHeader: await cookieHeaderFrom(page),
      postData: tampered,
      extraHeaders: captured.replayHeaders,
    });
    await expectActionBodyRejects(response, /не найден|устарел|попытк|invalid/i);
    expect(await fixture.auditCount()).toBe(0);
  });
});