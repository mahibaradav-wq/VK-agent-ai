import { expect, test, type Page } from "@playwright/test";

import { MANUAL_RESEND_VERSION_MISMATCH } from "../src/modules/publishing/manual-resend";
import { seedManualResendPost } from "./manual-resend-seed";

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForURL(/\/app/, { timeout: 15_000 });
}

test.describe("manual resend UI (P2.3)", () => {
  test("Owner flow: checkboxes, cancel, pending marker, no auto-publish", async ({ page }) => {
    const fixture = await seedManualResendPost("e2e-owner-flow");
    await login(page, fixture.ownerEmail, fixture.ownerPassword);
    await page.goto(`/app/posts/${fixture.postId}`);

    const authorizeButton = page.getByRole("button", { name: /разрешить повтор/i });
    await expect(authorizeButton).toBeVisible();
    await authorizeButton.click();

    const confirmButton = page.getByRole("button", { name: "Подтвердить разрешение" });
    await expect(confirmButton).toBeDisabled();
    await page.getByLabel(/публикации там нет/i).check();
    await expect(confirmButton).toBeDisabled();
    await page.getByLabel(/риск дубликата/i).check();
    await expect(confirmButton).toBeEnabled();

    await page.getByRole("button", { name: "Отмена" }).click();
    expect((await fixture.readTarget()).lastError ?? "").not.toMatch(/manual_resend/);

    await authorizeButton.click();
    await page.getByLabel(/публикации там нет/i).check();
    await page.getByLabel(/риск дубликата/i).check();
    await confirmButton.click();
    await expect(page.getByText(/повтор разрешён/i)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Поставьте публикацию в очередь/i)).toBeVisible();
    expect((await fixture.readTarget()).lastError).toMatch(/^manual_resend_pending:/);
    expect(await fixture.auditCount()).toBe(1);
    expect(fixture.vkAdapter.calls).toBe(1);
    await expect(page.getByRole("button", { name: /разрешить повтор/i })).toHaveCount(0);

    await page.getByRole("button", { name: /поставить в очередь/i }).click();
    await expect(page.getByText("Задача поставлена в очередь", { exact: false })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Задача: pending/i)).toBeVisible();
    await expect(page.getByText(/повтор поставлен в очередь/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /поставить в очередь/i })).toHaveCount(0);
    expect((await fixture.readTarget()).lastError).toMatch(/^manual_resend:/);
    expect(fixture.vkAdapter.calls).toBe(1);
  });

  test("Editor cannot see authorize button (server action covered in Vitest)", async ({ page }) => {
    const fixture = await seedManualResendPost("e2e-editor");
    await login(page, fixture.editorEmail, fixture.editorPassword);
    await page.context().addCookies([
      {
        name: "polka-workspace-id",
        value: fixture.workspaceId,
        url: "http://127.0.0.1:3000",
      },
    ]);
    await page.goto(`/app/posts/${fixture.postId}`);
    await expect(page.getByRole("button", { name: /разрешить повтор/i })).toHaveCount(0);
    await expect(page.locator('input[name="publishAttemptId"]')).toHaveCount(0);
  });

  test("enqueue after version change shows mismatch and does not publish", async ({ page }) => {
    const fixture = await seedManualResendPost("e2e-version");
    await login(page, fixture.ownerEmail, fixture.ownerPassword);
    await page.goto(`/app/posts/${fixture.postId}`);
    await page.getByRole("button", { name: /разрешить повтор/i }).click();
    await page.getByLabel(/публикации там нет/i).check();
    await page.getByLabel(/риск дубликата/i).check();
    await page.getByRole("button", { name: "Подтвердить разрешение" }).click();
    await expect(page.getByText(/повтор разрешён/i)).toBeVisible();

    await fixture.bumpVersion();
    await page.reload();
    await expect(page.getByRole("button", { name: /поставить в очередь/i })).toBeVisible();
    await page.getByRole("button", { name: /поставить в очередь/i }).click();
    await expect(page.getByText(MANUAL_RESEND_VERSION_MISMATCH)).toBeVisible({ timeout: 15_000 });
    expect(fixture.vkAdapter.calls).toBe(1);
  });

  test("enqueue processes only authorized VK target", async () => {
    const fixture = await seedManualResendPost("e2e-single-target", { platforms: ["vk", "telegram"] });
    await fixture.publishing.authorizeManualResend(fixture.ownerId, fixture.workspaceId, {
      targetId: fixture.targetId,
      publishAttemptId: fixture.attemptId,
      checkedPlatformAbsence: true,
      acknowledgeDuplicateRisk: true,
    });
    await fixture.publishing.enqueue(fixture.ownerId, fixture.workspaceId, fixture.postId);
    expect((await fixture.readTarget("vk")).lastError).toMatch(/^manual_resend:/);
    await fixture.publishing.processJob(fixture.jobId, "e2e-worker");
    expect((await fixture.readTarget("vk")).status).toBe("published");
    expect(fixture.vkAdapter.calls).toBe(2);
    expect(fixture.tgAdapter.calls).toBe(1);
    expect((await fixture.readTarget("telegram")).status).not.toBe("published");
  });
});