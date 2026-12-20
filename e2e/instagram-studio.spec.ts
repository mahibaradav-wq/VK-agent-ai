import { expect, test, type Page } from "@playwright/test";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

function platformCard(page: Page, label: string) {
  return page
    .getByRole("heading", { name: label, exact: true })
    .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
}

test("instagram studio: format, caption, save and isolation from tiktok", async ({ page }) => {
  await registerVerifyAndLogin(page, "e2e.instagram");
  await fillCreateProjectName(page, "Instagram E2E");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "Instagram E2E" })).toBeVisible({ timeout: 15_000 });

  await page.goto("/app/multi-studio");
  await page.locator('input[name="title"]').fill(`IG ${Date.now()}`);
  await page.locator('textarea[name="brief"]').fill("Карусель для Instagram.");
  await page.getByRole("button", { name: "Создать 5 материалов" }).click();
  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });

  const tiktok = platformCard(page, "TikTok");
  const tiktokScriptBefore = await tiktok.getByLabel("Сценарий (15–45 с)").inputValue();

  const card = platformCard(page, "Instagram");
  await card.getByLabel("Тип материала").selectOption("carousel");
  const caption = `Подпись ${Date.now()}`;
  await card.getByLabel("Подпись").fill(caption);
  await card.getByLabel("Хештеги (через запятую)").fill("brand, reels");
  await card.getByRole("button", { name: "Сохранить версию" }).click();
  await expect(card.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });

  await page.reload();
  const igAfter = platformCard(page, "Instagram");
  await expect(igAfter.getByLabel("Тип материала")).toHaveValue("carousel");
  await expect(igAfter.getByLabel("Подпись")).toHaveValue(caption);

  const tiktokAfter = platformCard(page, "TikTok");
  expect(await tiktokAfter.getByLabel("Сценарий (15–45 с)").inputValue()).toBe(tiktokScriptBefore);
});