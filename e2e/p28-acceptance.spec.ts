import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

function platformCard(page: Page, label: string) {
  return page
    .getByRole("heading", { name: label, exact: true })
    .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
}

const platforms = ["ВКонтакте", "Telegram", "Яндекс Дзен", "TikTok", "Instagram"] as const;

test("P2.8 operator acceptance: five platforms, media, calendar, simulated queue", async ({ page }) => {
  test.setTimeout(120_000);
  await registerVerifyAndLogin(page, "e2e.p28");
  await fillCreateProjectName(page, "P2.8 Acceptance UI");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "P2.8 Acceptance UI" })).toBeVisible({ timeout: 15_000 });

  await page.goto("/app/multi-studio");
  const ideaTitle = `P2.8 UI ${Date.now()}`;
  await page.locator('input[name="title"]').fill(ideaTitle);
  await page.locator('textarea[name="brief"]').fill("Операторский сценарий пяти площадок.");
  await page.getByRole("button", { name: "Создать 5 материалов" }).click();
  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });

  for (const label of platforms) {
    await expect(page.getByRole("heading", { name: label, exact: true })).toBeVisible();
  }

  const png = path.join(process.cwd(), "e2e", "fixtures", "pixel.png");
  for (const label of platforms) {
    const card = platformCard(page, label);
    await card.locator('input[name="title"]').fill(`${label} acceptance`);
    await card.locator('textarea[name="body"]').first().fill(`${label} export body`);
    await card.getByRole("button", { name: "Сохранить версию" }).click();
    await expect(card.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });
    await card.locator('input[type="file"]').setInputFiles(png);
    await card.getByRole("button", { name: "Прикрепить" }).click();
    await expect(card.getByText("Файл прикреплён к черновику.")).toBeVisible({ timeout: 15_000 });
  }

  const vk = platformCard(page, "ВКонтакте");
  const future = new Date(Date.now() + 3 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const localSlot = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T12:15`;
  await vk.locator('input[name="localDateTime"]').fill(localSlot);
  await vk.getByRole("button", { name: "Запланировать" }).click();
  await expect(vk.getByText("Материал запланирован.")).toBeVisible({ timeout: 10_000 });

  await page.goto(`/app/calendar?date=${localSlot.slice(0, 10)}&platform=vk`);
  await expect(page.getByTestId("calendar-platform-filter")).toBeVisible();
  await expect(page.getByRole("link", { name: "Мульти-студия" }).first()).toBeVisible({ timeout: 15_000 });

  await page.goto("/app/multi-studio");
  await page.getByRole("link", { name: ideaTitle }).click();
  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 15_000 });
  const vkAgain = platformCard(page, "ВКонтакте");
  await vkAgain.getByRole("button", { name: "В тестовую очередь" }).click();
  await expect(vkAgain.getByText(/Последняя очередь:/)).toBeVisible({ timeout: 15_000 });
  await expect(vkAgain.getByText("requires_manual_publishing")).toBeVisible({ timeout: 15_000 });
  await expect(vkAgain.getByText("published", { exact: true })).toHaveCount(0);
});
