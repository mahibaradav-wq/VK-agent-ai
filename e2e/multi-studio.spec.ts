import { expect, test, type Page } from "@playwright/test";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

function platformCard(page: Page, label: string) {
  return page
    .getByRole("heading", { name: label, exact: true })
    .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
}

test("multi-studio: one idea creates five independent drafts", async ({ page }) => {
  await registerVerifyAndLogin(page, "e2e.multistudio");
  await fillCreateProjectName(page, "Мульти-студия E2E");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "Мульти-студия E2E" })).toBeVisible({ timeout: 15_000 });

  await page.goto("/app/multi-studio");
  await expect(page.getByRole("heading", { name: "Мульти-студия", level: 1 })).toBeVisible();

  const ideaTitle = `Идея ${Date.now()}`;
  await page.locator('input[name="title"]').fill(ideaTitle);
  await page.locator('textarea[name="brief"]').fill("Общий бриф для пяти площадок.");
  await page.getByRole("button", { name: "Создать 5 материалов" }).click();

  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "Пять материалов" })).toBeVisible();
  await expect(page.getByRole("heading", { name: ideaTitle, level: 2 })).toBeVisible();
  for (const label of ["ВКонтакте", "Telegram", "Яндекс Дзен", "TikTok", "Instagram"]) {
    await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
  }

  const telegramCard = platformCard(page, "Telegram");
  const tgBodyBefore = await telegramCard.locator("textarea").first().inputValue();

  const vkOnly = `VK уникальный ${Date.now()}`;
  const vkCard = platformCard(page, "ВКонтакте");
  await vkCard.locator('input[name="title"]').fill(vkOnly);
  await vkCard.getByRole("button", { name: "Сохранить версию" }).click();
  await expect(page.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });

  const tgBodyAfter = await telegramCard.locator("textarea").first().inputValue();
  expect(tgBodyAfter).toBe(tgBodyBefore);
  await expect(vkCard.locator('input[name="title"]')).toHaveValue(vkOnly);

  await vkCard.getByRole("button", { name: "В тестовую очередь" }).click();
  await page.waitForTimeout(1500);
  await expect(vkCard.getByText(/Последняя очередь:/)).toBeVisible({ timeout: 15_000 });
});