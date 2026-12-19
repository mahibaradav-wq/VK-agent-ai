import { describe, expect, it } from "vitest";

import { latestStudioBanner, stampStudioState } from "@/modules/studio/studio-banner";

describe("studio action banners", () => {
  it("shows a successful restore after an earlier save", () => {
    const save = { ...stampStudioState("success", "Черновик сохранён."), completedAt: 10 };
    const restore = { ...stampStudioState("success", "Восстановлена версия 1."), completedAt: 20 };
    expect(latestStudioBanner([save, restore]).message).toBe("Восстановлена версия 1.");
  });

  it("shows a failed restore instead of a previous success", () => {
    const save = { ...stampStudioState("success", "Черновик сохранён."), completedAt: 10 };
    const restore = { ...stampStudioState("invalid", "Версия не найдена."), completedAt: 20 };
    const latest = latestStudioBanner([save, restore]);
    expect(latest.status).toBe("invalid");
    expect(latest.message).toBe("Версия не найдена.");
  });

  it("shows a successful schedule after save", () => {
    const save = { ...stampStudioState("success", "Черновик сохранён."), completedAt: 10 };
    const schedule = { ...stampStudioState("success", "Материал запланирован."), completedAt: 30 };
    expect(latestStudioBanner([save, schedule]).message).toBe("Материал запланирован.");
  });

  it("shows a failed schedule instead of a previous success", () => {
    const save = { ...stampStudioState("success", "Черновик сохранён."), completedAt: 10 };
    const schedule = { ...stampStudioState("invalid", "Укажите локальные дату и время."), completedAt: 40 };
    const latest = latestStudioBanner([save, schedule]);
    expect(latest.status).toBe("invalid");
    expect(latest.message).toMatch(/дату и время/);
  });

  it("keeps the last completed action across a sequence", () => {
    const save = { ...stampStudioState("success", "Черновик сохранён."), completedAt: 1 };
    const restore = { ...stampStudioState("success", "Восстановлена версия 2."), completedAt: 2 };
    const schedule = { ...stampStudioState("success", "Материал запланирован."), completedAt: 3 };
    expect(latestStudioBanner([save, restore, schedule]).message).toBe("Материал запланирован.");
  });

  it("does not treat idle or unstamped states as a completed result", () => {
    const idle = { status: "idle" as const, message: "" };
    const stale = { status: "success" as const, message: "Черновик сохранён." };
    expect(latestStudioBanner([idle, stale]).message).toBe("");
  });
});
