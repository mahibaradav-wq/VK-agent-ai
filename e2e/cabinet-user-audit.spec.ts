import { expect, test } from "@playwright/test";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

test("first login selects the starter project and keeps cabinet flows usable", async ({ page }) => {
  await page.goto("/register");
  await expect(page.getByRole("heading", { name: /Создайте аккаунт/ })).toBeVisible();

  await registerVerifyAndLogin(page, "e2e.audit");
  await expect(page.getByText("Сейчас:")).toBeVisible();
  await expect(page.getByText("Дом по полочкам").first()).toBeVisible();
  await expect(page.getByText("Проект не выбран")).toHaveCount(0);

  await page.goto("/app/calendar");
  await expect(page.getByText("Календарь").first()).toBeVisible();
  await expect(page.getByText(/Проект не выбран, поэтому календарь пустой/)).toHaveCount(0);
  await expect(page.getByText(/Запланировано:/)).toBeVisible();

  await page.goto("/app/connections");
  await expect(page.getByRole("heading", { name: "Дом по полочкам" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Подключить Telegram" })).toBeVisible();
  await expect(page.getByText("Выберите проект, чтобы подключить Telegram и ВКонтакте.")).toHaveCount(0);

  await page.goto("/app/studio");
  await expect(page.getByRole("heading", { name: "Пост + визуал", level: 1 })).toBeVisible();
  await expect(page.getByText("Выберите проект в шапке кабинета")).toHaveCount(0);

  await page.goto("/app/multi-studio");
  await expect(page.getByRole("heading", { name: "Мульти-студия", level: 1 })).toBeVisible();
  await expect(page.getByText("Выберите активный проект.")).toHaveCount(0);

  await page.goto("/app/products");
  await expect(page.getByRole("heading", { name: "Дом по полочкам" })).toBeVisible();

  await page.goto("/app");
  const rename = `Клуб аудита ${Date.now()}`;
  await page
    .locator("form")
    .filter({ has: page.getByRole("button", { name: "Сохранить название" }) })
    .locator('input[name="name"]')
    .fill(rename);
  await page.getByRole("button", { name: "Сохранить название" }).click();
  await expect(page.getByRole("heading", { name: rename })).toBeVisible({ timeout: 15_000 });

  await page.reload();
  await expect(page.getByRole("heading", { name: rename })).toBeVisible();
  await expect(page.getByText("Сейчас:")).toBeVisible();

  await fillCreateProjectName(page, "Второй клуб аудита");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "Второй клуб аудита" })).toBeVisible({ timeout: 15_000 });
});

test("two projects without a cookie ask to choose a club instead of showing empty calendars", async ({
  page,
  context,
}) => {
  await registerVerifyAndLogin(page, "e2e.audit.multi");
  await fillCreateProjectName(page, "Второй клуб без cookie");
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name: "Второй клуб без cookie" })).toBeVisible({ timeout: 15_000 });

  const cookies = await context.cookies();
  await context.clearCookies();
  await context.addCookies(cookies.filter((cookie) => cookie.name !== "polka-project-id"));

  await page.goto("/app/calendar");
  await expect(page.getByText("Проект не выбран. Выберите клуб")).toBeVisible();
  await expect(page.getByText(/Проект не выбран, поэтому календарь пустой/)).toBeVisible();

  await page.goto("/app/connections");
  await expect(page.getByRole("heading", { name: "Нет проекта" })).toBeVisible();
  await expect(page.getByText("Выберите проект, чтобы подключить Telegram и ВКонтакте.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Подключить Telegram" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Подключить через Bot API" })).toHaveCount(0);
});
