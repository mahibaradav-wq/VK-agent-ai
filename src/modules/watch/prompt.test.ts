import { describe, expect, it } from "vitest";

import { ideaToAgentPrompt, watchIdeaAgentHref } from "@/modules/watch/prompt";

describe("watch idea brief", () => {
  it("turns a wall idea into an editable agent brief", () => {
    const prompt = ideaToAgentPrompt("Специи на вид || Соседи пишут про хаос на полке || Куда деть 12 баночек");
    expect(prompt).toContain("Это бриф идеи, а не готовый текст");
    expect(prompt).toContain("Тема: Специи на вид");
    expect(prompt).toContain("Почему сейчас: Соседи пишут про хаос на полке");
    expect(prompt).toContain("Хук первой строки: Куда деть 12 баночек");
  });

  it("uses the selected project name instead of a fixed workspace brand", () => {
    expect(ideaToAgentPrompt("Тема || Причина || Хук", "Нина Дарина расскажет")).toContain("сообщества «Нина Дарина расскажет»");
    expect(ideaToAgentPrompt("Тема || Причина || Хук", "  ")).toContain("сообщества «наше сообщество»");
  });

  it("opens the agent brief with VK as the platform", () => {
    const item = "Специи на вид || why || hook";
    const href = watchIdeaAgentHref(item, "Нина Дарина расскажет");
    expect(href.startsWith("/app/studio?")).toBe(true);
    expect(href.endsWith("#agent-brief")).toBe(true);
    const query = href.slice("/app/studio?".length, href.indexOf("#"));
    const params = new URLSearchParams(query);
    expect(params.get("platform")).toBe("vk");
    expect(params.get("prompt")).toBe(ideaToAgentPrompt(item, "Нина Дарина расскажет"));
    expect(params.get("prompt")).toContain("сообщества «Нина Дарина расскажет»");
  });
});
