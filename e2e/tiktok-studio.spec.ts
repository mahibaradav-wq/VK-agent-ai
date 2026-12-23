import { expect, test, type Page } from "@playwright/test";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

function platformCard(page: Page, label: string) {
  return page
    .getByRole("heading", { name: label, exact: true })
    .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
}

test("tiktok studio: script, metadata, save and reload", async ({ page }) => {
  await registerVerifyAndLogin(page, "e2e.tiktok");
  await fillCreateProjectName(page, "TikTok E2E");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "TikTok E2E" })).toBeVisible({ timeout: 15_000 });

  await page.goto("/app/multi-studio");
  const ideaTitle = `TikTok идея ${Date.now()}`;
  await page.locator('input[name="title"]').fill(ideaTitle);
  await page.locator('textarea[name="brief"]').fill("Сценарий для короткого видео.");
  await page.getByRole("button", { name: "Создать 5 материалов" }).click();
  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });

  const card = platformCard(page, "TikTok");
  const script = `Хук ${Date.now()}`;
  await card.getByLabel("Сценарий (15–45 с)").fill(script);
  await card.getByLabel("Описание").fill("Описание для TikTok");
  await card.getByLabel("Хештеги (через запятую)").fill("polka, test");
  await card.getByLabel("Alt обложки").fill("Обложка тест");

  await card.getByRole("button", { name: "Сохранить версию" }).click();
  await expect(card.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });

  await page.reload();
  const cardAfter = platformCard(page, "TikTok");
  await expect(cardAfter.getByLabel("Сценарий (15–45 с)")).toHaveValue(script);
  await expect(cardAfter.getByLabel("Хештеги (через запятую)")).toHaveValue("polka, test");
  await expect(cardAfter.locator("p", { hasText: "Предпросмотр" }).first()).toBeVisible();
});