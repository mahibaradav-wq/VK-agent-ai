import { expect, test, type Page } from "@playwright/test";

import { seedManualResendPost } from "./manual-resend-seed";

async function login(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Войти" }).click();
  await page.waitForURL(/\/app/, { timeout: 15_000 });
}

test("manual resend: cancel does not authorize; confirm does not auto-publish", async ({ page }) => {
  const fixture = await seedManualResendPost("e2e-manual-resend");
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
  await expect(authorizeButton).toBeVisible();
  const targetAfterCancel = await fixture.readTarget();
  expect(targetAfterCancel.lastError ?? "").not.toMatch(/manual_resend/);

  await authorizeButton.click();
  await page.getByLabel(/публикации там нет/i).check();
  await page.getByLabel(/риск дубликата/i).check();
  await confirmButton.click();
  await expect(page.getByText(/повтор разрешён/i)).toBeVisible({ timeout: 15_000 });

  const targetAuthorized = await fixture.readTarget();
  expect(targetAuthorized.lastError).toMatch(/^manual_resend_pending:/);
  expect(await fixture.auditCount()).toBe(1);
  await expect(page.getByRole("button", { name: /разрешить повтор/i })).toHaveCount(0);
});