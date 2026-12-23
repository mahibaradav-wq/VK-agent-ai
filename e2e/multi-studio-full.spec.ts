import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

function platformCard(page: Page, label: string) {
  return page
    .getByRole("heading", { name: label, exact: true })
    .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
}

test("multi-studio full path: edit, media, versions, calendar, queue", async ({ page }) => {
  await registerVerifyAndLogin(page, "e2e.multistudio.full");
  await fillCreateProjectName(page, "Full path E2E");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "Full path E2E" })).toBeVisible({ timeout: 15_000 });

  await page.goto("/app/multi-studio");
  const ideaTitle = `Полный путь ${Date.now()}`;
  await page.locator('input[name="title"]').fill(ideaTitle);
  await page.locator('textarea[name="brief"]').fill("Сквозной сценарий P2.5.");
  await page.getByRole("button", { name: "Создать 5 материалов" }).click();
  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });
  const ideaUrl = page.url();

  const telegram = platformCard(page, "Telegram");
  const tgBefore = await telegram.locator('textarea[name="body"]').first().inputValue();
  const vk = platformCard(page, "ВКонтакте");
  await vk.locator('input[name="title"]').fill(`VK ${Date.now()}`);
  await vk.getByRole("button", { name: "Сохранить версию" }).click();
  await expect(vk.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });
  expect(await telegram.locator('textarea[name="body"]').first().inputValue()).toBe(tgBefore);

  await telegram.locator('textarea[name="body"]').first().fill(`TG уникальный ${Date.now()}`);
  await telegram.getByRole("button", { name: "Сохранить версию" }).click();
  await expect(telegram.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });

  const png = path.join(process.cwd(), "e2e", "fixtures", "pixel.png");
  for (const label of ["ВКонтакте", "Telegram", "TikTok"]) {
    const card = platformCard(page, label);
    await card.locator('input[type="file"]').setInputFiles(png);
    await card.getByRole("button", { name: "Прикрепить" }).click();
    await expect(card.getByText("Файл прикреплён к черновику.")).toBeVisible({ timeout: 15_000 });
  }

  await vk.locator('input[name="title"]').fill(`VK v3 ${Date.now()}`);
  await vk.getByRole("button", { name: "Сохранить версию" }).click();
  await expect(vk.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });
  const versionSelect = vk.locator('select[name="versionNumber"]');
  await expect(versionSelect).toBeVisible({ timeout: 10_000 });
  await versionSelect.selectOption("1");
  await vk.getByRole("button", { name: "Восстановить" }).click();
  await expect(vk.getByText("Восстановлена версия 1.")).toBeVisible({ timeout: 10_000 });
  await expect(vk.getByText("Черновик сохранён.")).toHaveCount(0);
  await expect(vk.getByText(/Тип: wall_post · v\d+/)).toBeVisible({ timeout: 10_000 });
  await expect(vk.locator('select[name="versionNumber"] option:checked')).toContainText("restore:v1");

  const future = new Date(Date.now() + 3 * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const localSlot = `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T11:30`;
  await vk.locator('input[name="localDateTime"]').fill(localSlot);
  await vk.getByRole("button", { name: "Запланировать" }).click();
  await expect(vk.getByText("Материал запланирован.")).toBeVisible({ timeout: 10_000 });
  await expect(vk.getByText("Восстановлена версия 1.")).toHaveCount(0);
  await page.reload();
  const vkScheduled = platformCard(page, "ВКонтакте");
  await expect(vkScheduled.getByText("scheduled", { exact: true })).toBeVisible({ timeout: 15_000 });

  await page.goto(`/app/calendar?date=${localSlot.slice(0, 10)}`);
  await expect(page.getByText("Календарь").first()).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("calendar-platform-filter")).toBeVisible();
  await page.getByTestId("calendar-platform-filter").getByRole("link", { name: "ВКонтакте" }).click();
  await expect(page).toHaveURL(/platform=vk/);
  const calendarEvent = page.locator("article").filter({ hasText: "слот" }).first();
  await expect(calendarEvent.getByTestId("calendar-draft-media")).toBeVisible({ timeout: 15_000 });
  await expect(calendarEvent.getByRole("button", { name: "Перенести" })).toHaveCount(0);
  await expect(calendarEvent.getByRole("link", { name: "Мульти-студия" })).toBeVisible({ timeout: 15_000 });
  await calendarEvent.getByRole("link", { name: "Мульти-студия" }).click();
  await page.waitForURL(/\/app\/multi-studio\/[^/]+/, { timeout: 15_000 });

  await page.goto(ideaUrl);
  await vk.getByRole("button", { name: "В тестовую очередь" }).click();
  await page.waitForTimeout(1500);
  await expect(vk.getByText(/Последняя очередь:/)).toBeVisible({ timeout: 15_000 });
});