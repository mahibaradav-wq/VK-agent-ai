import { mkdirSync } from "node:fs";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { fillCreateProjectName, registerVerifyAndLogin } from "./helpers";

const ARTIFACT_DIR = "/opt/cursor/artifacts";
const PNG = path.join(process.cwd(), "e2e", "fixtures", "pixel.png");
const platforms = [
  { id: "vk", label: "ВКонтакте" },
  { id: "telegram", label: "Telegram" },
  { id: "zen", label: "Яндекс Дзен" },
  { id: "tiktok", label: "TikTok" },
  { id: "instagram", label: "Instagram" },
] as const;

function platformCard(page: Page, label: string) {
  return page
    .getByRole("heading", { name: label, exact: true })
    .locator("xpath=ancestor::div[contains(@class,'rounded-3xl')][1]");
}

function futureSlot(daysAhead: number, hour: number, minute: number) {
  const future = new Date(Date.now() + daysAhead * 86_400_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(hour)}:${pad(minute)}`;
}

async function shot(page: Page, name: string) {
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(ARTIFACT_DIR, `p29-${name}.png`), fullPage: true });
}

async function createProject(page: Page, name: string) {
  await page.goto("/app");
  await fillCreateProjectName(page, name);
  await page.getByRole("button", { name: "Создать проект" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible({ timeout: 15_000 });
}

async function createIdea(page: Page, title: string, brief: string) {
  await page.goto("/app/multi-studio");
  await page.locator('input[name="title"]').fill(title);
  await page.locator('textarea[name="brief"]').fill(brief);
  await page.getByRole("button", { name: "Создать 5 материалов" }).click();
  await page.waitForURL(/\/app\/multi-studio\//, { timeout: 20_000 });
}

test.describe("P2.9 operational UI acceptance", () => {
  test("login, workspace, navigation, empty states, logout", async ({ page }) => {
    await page.goto("/app/multi-studio");
    await expect(page).toHaveURL(/\/login/);

    const email = await registerVerifyAndLogin(page, "p29.nav");
    await expect(page.getByRole("heading", { name: "Дом по полочкам" })).toBeVisible();
    await shot(page, "workspace-home");
    await createProject(page, "P2.9 Nav");

    await page.goto("/app/multi-studio");
    await expect(page.getByText("Пока нет идей в мульти-студии.")).toBeVisible();
    await shot(page, "empty-multi-studio");

    for (const item of ["Проекты", "Календарь", "Студия", "Мульти-студия", "Идеи", "Товары", "Подключения"]) {
      await page.getByRole("navigation", { name: "Кабинет" }).getByRole("link", { name: item, exact: true }).click();
      await expect(page.getByRole("navigation", { name: "Кабинет" })).toBeVisible();
    }

    await page.goto("/app/ideas");
    await expect(page.getByRole("heading", { name: "Темы для этого клуба" })).toBeVisible();

    await page.getByRole("button", { name: "Выйти" }).click();
    await expect(page).toHaveURL(/\/$/);
    await page.goto("/app");
    await expect(page).toHaveURL(/\/login/);

    await page.goto("/login");
    await page.locator('input[name="email"]').fill(email);
    await page.locator('input[name="password"]').fill("password123");
    await page.getByRole("button", { name: "Войти" }).click();
    await page.waitForURL(/\/app/, { timeout: 15_000 });
    await expect(page.getByRole("navigation", { name: "Кабинет" })).toBeVisible();
  });

  test("complete five-platform user journey with isolation, versions, media, calendar, queue, export", async ({
    page,
  }) => {
    test.setTimeout(180_000);
    await registerVerifyAndLogin(page, "p29.journey");
    await createProject(page, "P2.9 Journey");
    await createIdea(page, "P29-IDEA-001", "Детерминированный бриф P2.9.");
    const ideaUrl = page.url();

    for (const platform of platforms) {
      await expect(page.getByRole("heading", { name: platform.label, exact: true })).toBeVisible();
    }
    await shot(page, "five-platform-editors");

    const unique: Record<string, string> = {};
    for (const platform of platforms) {
      const card = platformCard(page, platform.label);
      unique[platform.id] = `P29-${platform.id}-v1`;
      await card.locator('input[name="title"]').fill(unique[platform.id]!);
      await card.locator('textarea[name="body"]').first().fill(`export-body-${platform.id}`);
      if (platform.id === "tiktok") {
        await card.getByLabel("Сценарий (15–45 с)").fill("P29 tiktok script");
        await card.getByLabel("Описание").fill("P29 tiktok description");
        await card.getByLabel("Хештеги (через запятую)").fill("p29, tiktok");
      }
      if (platform.id === "instagram") {
        await card.getByLabel("Тип материала").selectOption("carousel");
        await card.getByLabel("Подпись").fill("P29 instagram caption");
        await card.getByLabel("Хештеги (через запятую)").fill("p29, instagram");
      }
      await card.getByRole("button", { name: "Сохранить версию" }).click();
      await expect(card.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });
    }

    const vk = platformCard(page, "ВКонтакте");
    await vk.locator('input[name="title"]').fill("P29-vk-v2");
    await vk.getByRole("button", { name: "Сохранить версию" }).click();
    await expect(vk.getByText("Черновик сохранён.")).toBeVisible({ timeout: 10_000 });
    await vk.locator('select[name="versionNumber"]').selectOption("2");
    await vk.getByRole("button", { name: "Восстановить" }).click();
    await expect(vk.getByText("Восстановлена версия 2.")).toBeVisible({ timeout: 10_000 });
    await expect(vk.locator('input[name="title"]')).toHaveValue("P29-vk-v1");
    await expect(vk.locator('textarea[name="body"]').first()).toHaveValue("export-body-vk");

    const telegram = platformCard(page, "Telegram");
    await expect(telegram.locator('input[name="title"]')).toHaveValue("P29-telegram-v1");
    await expect(telegram.locator('textarea[name="body"]').first()).toHaveValue("export-body-telegram");

    for (const platform of platforms) {
      const card = platformCard(page, platform.label);
      await card.locator('input[type="file"]').setInputFiles(PNG);
      await card.getByRole("button", { name: "Прикрепить" }).click();
      await expect(card.getByText("Файл прикреплён к черновику.")).toBeVisible({ timeout: 15_000 });
    }

    const mediaHref = await vk.locator('a[href^="/api/media/"]').first().getAttribute("href");
    expect(mediaHref).toBeTruthy();
    const mediaPage = await page.context().newPage();
    const mediaResponse = await mediaPage.goto(mediaHref!);
    expect(mediaResponse?.status()).toBe(200);
    const downloadPromise = mediaPage.waitForEvent("download");
    await mediaPage.goto(`${mediaHref!}?download=1`).catch(() => undefined);
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toMatch(/pixel\.png/i);
    await mediaPage.close();

    await vk.getByRole("button", { name: "Убрать" }).click();
    await expect(vk.getByText("Медиа отвязано.")).toBeVisible({ timeout: 10_000 });
    await vk.locator('input[type="file"]').setInputFiles(PNG);
    await vk.getByRole("button", { name: "Прикрепить" }).click();
    await expect(vk.getByText("Файл прикреплён к черновику.")).toBeVisible({ timeout: 15_000 });

    const firstSlot = futureSlot(4, 10, 0);
    const secondSlot = futureSlot(4, 16, 30);
    for (const [index, platform] of platforms.entries()) {
      const card = platformCard(page, platform.label);
      const slot = futureSlot(4, 10 + index, 0);
      await card.locator('input[name="localDateTime"]').fill(slot);
      await card.getByRole("button", { name: "Запланировать" }).click();
      await expect(card.getByText("Материал запланирован.")).toBeVisible({ timeout: 10_000 });
    }

    await vk.locator('input[name="localDateTime"]').fill(secondSlot);
    await vk.getByRole("button", { name: "Запланировать" }).click();
    await expect(vk.getByText("Материал запланирован.")).toBeVisible({ timeout: 10_000 });

    await page.goto(`/app/calendar?date=${firstSlot.slice(0, 10)}&platform=vk`);
    await expect(page.getByTestId("calendar-platform-filter")).toBeVisible();
    await expect(page.getByText("P29-vk-v1").or(page.getByText("P29-vk-v2"))).toBeVisible({ timeout: 15_000 });
    await page.getByTestId("calendar-platform-filter").getByRole("link", { name: "Telegram" }).click();
    await expect(page).toHaveURL(/platform=telegram/);
    await expect(page.getByText("P29-telegram-v1")).toBeVisible({ timeout: 15_000 });
    await shot(page, "calendar-telegram-filter");

    await page.goto(ideaUrl);
    for (const platform of platforms) {
      const card = platformCard(page, platform.label);
      await card.getByRole("button", { name: "В тестовую очередь" }).click();
      const cardAfter = platformCard(page, platform.label);
      await expect(cardAfter.getByText(/Последняя очередь:/)).toBeVisible({ timeout: 15_000 });
      await expect(cardAfter.getByText("published", { exact: true })).toHaveCount(0);
      await expect(cardAfter.getByText("requires_manual_publishing")).toBeVisible({ timeout: 15_000 });
    }
    await shot(page, "queue-manual-status");

    await vk.locator('input[name="title"]').fill("");
    await vk.getByRole("button", { name: "Сохранить версию" }).click();
    await expect(vk.getByText("Заголовок и текст обязательны.")).toBeVisible({ timeout: 10_000 });
    await vk.locator('input[name="title"]').fill("P29-vk-v1");
  });

  test("each platform editor has fields, preview, validation and honest export status", async ({ page }) => {
    test.setTimeout(120_000);
    await registerVerifyAndLogin(page, "p29.platforms");
    await createProject(page, "P2.9 Platforms");
    await createIdea(page, "P29-PLATFORMS", "Проверка пяти редакторов.");

    await expect(platformCard(page, "ВКонтакте").getByText("Текст и медиа для стены сообщества.")).toBeVisible();
    await expect(platformCard(page, "Telegram").getByText("Пост канала с учётом лимита Telegram.")).toBeVisible();
    await expect(
      platformCard(page, "Яндекс Дзен").getByText("Подготовка статьи и экспорт для ручной публикации."),
    ).toBeVisible();
    await expect(page.getByText("TikTok — сценарий и метаданные")).toBeVisible();
    await expect(page.getByText("Instagram — Graph API требует бизнес-аккаунт")).toBeVisible();

    for (const platform of platforms) {
      const card = platformCard(page, platform.label);
      await expect(card.getByText("Предпросмотр", { exact: true })).toBeVisible();
      await expect(card.locator('input[name="title"]')).toBeVisible();
      await expect(card.locator('textarea[name="body"]').first()).toBeVisible();
      await expect(card.getByRole("button", { name: "Сохранить версию" })).toBeVisible();
      await expect(card.getByRole("button", { name: "В тестовую очередь" })).toBeVisible();
      await expect(card.getByRole("button", { name: "Запланировать" })).toBeVisible();
      await expect(card.locator('input[type="file"]')).toBeVisible();
    }
    await shot(page, "platform-previews");
  });

  test("responsive cabinet and multi-studio remain usable", async ({ page }) => {
    await registerVerifyAndLogin(page, "p29.responsive");
    await createProject(page, "P2.9 Responsive");
    for (const viewport of [
      { name: "desktop", width: 1280, height: 720 },
      { name: "phone", width: 390, height: 844 },
    ]) {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto("/app/multi-studio");
      await expect(page.getByRole("button", { name: "Создать 5 материалов" })).toBeVisible();
      await page.goto("/app/calendar");
      await expect(page.getByText("Календарь").first()).toBeVisible();
      await shot(page, `responsive-${viewport.name}`);
    }
  });
});
