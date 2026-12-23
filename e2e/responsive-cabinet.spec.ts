import { expect, test } from "@playwright/test";

import { registerVerifyAndLogin } from "./helpers";

const viewports = [
  { name: "desktop", width: 1280, height: 720 },
  { name: "tablet", width: 834, height: 1112 },
  { name: "phone", width: 390, height: 844 },
] as const;

for (const viewport of viewports) {
  test(`P2.4 responsive: login and cabinet shell (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto("/login");
    await expect(page.getByRole("button", { name: "Войти" })).toBeVisible();
    await registerVerifyAndLogin(page, `p24.${viewport.name}`);
    await expect(page.getByRole("navigation", { name: "Кабинет" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Кабинет" }).getByRole("link", { name: "Проекты", exact: true })).toBeVisible();
    await expect(page.getByText("Сейчас:")).toBeVisible();
    for (const path of ["/app/calendar", "/app/studio", "/app/multi-studio", "/app/ideas", "/app/products", "/app/connections"]) {
      await page.goto(path);
      await expect(page.getByRole("navigation", { name: "Кабинет" })).toBeVisible();
      await expect(page.getByText("Сейчас:")).toBeVisible();
    }
  });
}