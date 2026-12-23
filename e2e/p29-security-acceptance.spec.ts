import { expect, test } from "@playwright/test";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

test.describe("P2.9 multi-user and security acceptance", () => {
  test("unauthenticated routes and APIs stay closed", async ({ page, request }) => {
    for (const path of ["/app", "/app/multi-studio", "/app/calendar", "/admin"]) {
      const response = await request.get(path, { maxRedirects: 0 });
      expect([302, 307, 308], path).toContain(response.status());
      expect(response.headers().location ?? "").toMatch(/login/);
    }
    const media = await request.get("/api/media/missing-id", { maxRedirects: 0 });
    expect(media.status()).toBe(401);
    await page.goto("/app/studio");
    await expect(page).toHaveURL(/\/login/);
  });

  test("workspace isolation, media denial, logout invalidation", async ({ browser }) => {
    const ownerContext = await browser.newContext();
    const strangerContext = await browser.newContext();
    const owner = await ownerContext.newPage();
    const stranger = await strangerContext.newPage();

    await registerVerifyAndLogin(owner, "p29.owner");
    await owner.goto("/app");
    await fillCreateProjectName(owner, "P2.9 Owner Project");
    await owner.getByRole("button", { name: "Создать проект" }).click();
    await expect(owner.getByRole("heading", { name: "P2.9 Owner Project" })).toBeVisible({ timeout: 15_000 });
    await owner.goto("/app/multi-studio");
    await owner.locator('input[name="title"]').fill("P29-SECRET-IDEA");
    await owner.locator('textarea[name="brief"]').fill("Не должно быть видно другому пользователю.");
    await owner.getByRole("button", { name: "Создать 5 материалов" }).click();
    await owner.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });
    const secretUrl = owner.url();

    const vk = owner
      .getByRole("heading", { name: "ВКонтакте", exact: true })
      .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
    await vk.locator('input[type="file"]').setInputFiles("e2e/fixtures/pixel.png");
    await vk.getByRole("button", { name: "Прикрепить" }).click();
    await expect(vk.getByText("Файл прикреплён к черновику.")).toBeVisible({ timeout: 15_000 });
    const mediaHref = await vk.locator('a[href^="/api/media/"]').first().getAttribute("href");
    expect(mediaHref).toBeTruthy();

    await registerVerifyAndLogin(stranger, "p29.stranger");
    await stranger.goto(secretUrl);
    await expect(stranger.getByText("P29-SECRET-IDEA")).toHaveCount(0);
    await expect(stranger.getByRole("heading", { name: "Пять материалов" })).toHaveCount(0);

    const stolenMedia = await stranger.request.get(mediaHref!);
    expect(stolenMedia.status()).toBe(404);

    await owner.goto("/admin");
    await expect(owner.getByText("Недостаточно прав для админки")).toBeVisible();

    const ownerCookies = await ownerContext.cookies();
    await owner.getByRole("button", { name: "Выйти" }).click();
    await expect(owner).toHaveURL(/\/$/);
    const reused = await ownerContext.request.get("/app", {
      maxRedirects: 0,
      headers: { cookie: ownerCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ") },
    });
    expect([302, 307, 308]).toContain(reused.status());

    await ownerContext.close();
    await strangerContext.close();
  });

  test("session invalidation after password reset denies the old cookie", async ({ browser }) => {
    const oldContext = await browser.newContext();
    const oldPage = await oldContext.newPage();
    const email = await registerVerifyAndLogin(oldPage, "p29.session");
    await oldPage.goto("/app/calendar");
    await expect(oldPage.getByText("Календарь").first()).toBeVisible();

    const resetContext = await browser.newContext();
    const resetPage = await resetContext.newPage();
    await resetPage.goto("/forgot-password");
    await resetPage.locator('input[name="email"]').fill(email);
    await resetPage.getByRole("button", { name: "Запросить восстановление" }).click();
    await resetPage.waitForTimeout(500);
    await resetPage.goto("/dev/mailbox?all=1");
    const card = resetPage.locator(`[data-mail-to="${email}"][data-mail-kind="reset_password"]`).first();
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.getByRole("link").first().click();
    await resetPage.waitForURL(/\/reset-password\?token=/);
    await resetPage.locator('input[name="password"]').fill("p29-new-password");
    await resetPage.getByRole("button", { name: "Сохранить новый пароль" }).click();
    await expect(resetPage.getByText("Пароль обновлён")).toBeVisible({ timeout: 15_000 });
    await resetContext.close();

    await oldPage.goto("/app");
    await expect(oldPage).toHaveURL(/\/login/);
    expect(new URL(oldPage.url()).searchParams.get("session")).toBe("expired");
    await oldContext.close();
  });
});
