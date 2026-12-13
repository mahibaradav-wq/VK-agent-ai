import { describe, expect, it } from "vitest";

import {
  agentUsageUnits,
  aspectLabel,
  defaultCarouselCount,
  defaultVisualAspect,
  imageSizeForAspect,
  isVisualKindLive,
  parseCarouselCount,
  parseVisualAspect,
  parseVisualKind,
  prepareVisualPrompt,
  slideVisualPrompt,
  studioReviseReserveUnits,
  visualAspectsByKind,
} from "@/modules/ai/visual";

describe("visual studio helpers", () => {
  it("defaults stills to 4:5 and video to 9:16", () => {
    expect(defaultVisualAspect()).toBe("4:5");
    expect(defaultVisualAspect("carousel")).toBe("4:5");
    expect(defaultVisualAspect("video")).toBe("9:16");
    expect(imageSizeForAspect("4:5")).toBe("1024x1536");
    expect(imageSizeForAspect("9:16")).toBe("1024x1536");
    expect(imageSizeForAspect("16:9")).toBe("1536x1024");
    expect(aspectLabel("4:5")).toContain("1080×1350");
    expect(visualAspectsByKind.video).toEqual(["9:16", "16:9"]);
  });

  it("builds a brand visual request from the brief without calling a model", () => {
    const prompt = prepareVisualPrompt({
      brief: "Как освободить пространство в вашей квартире?",
      kind: "image",
      aspect: "4:5",
      title: "Полки без хаоса",
    });
    expect(prompt).toContain("User brief: Как освободить пространство в вашей квартире?");
    expect(prompt).toContain("Topic: Полки без хаоса");
    expect(prompt).toContain("1080×1350");
    expect(prompt).toContain("#F3EEE5");
    expect(prompt).toContain("Дом по полочкам");
    expect(prompt).not.toMatch(/watermarks.*required/i);
  });

  it("keeps a carousel card count between 2 and 10", () => {
    expect(parseCarouselCount(undefined, "image")).toBe(1);
    expect(parseCarouselCount("", "carousel")).toBe(defaultCarouselCount);
    expect(parseCarouselCount(1, "carousel")).toBe(2);
    expect(parseCarouselCount(4, "carousel")).toBe(4);
    expect(parseCarouselCount(15, "carousel")).toBe(10);
    // Max reserve: each copy may draft+revise (×2) plus visual assets.
    expect(agentUsageUnits("image")).toBe(3);
    expect(agentUsageUnits("image", undefined, 2)).toBe(5);
    expect(agentUsageUnits("carousel", 4)).toBe(6);
    expect(agentUsageUnits("carousel", 4, 2)).toBe(8);
    expect(agentUsageUnits("video")).toBe(6);
    expect(agentUsageUnits("video", 8, 2)).toBe(8);
    expect(agentUsageUnits("video", 4)).toBe(4);
    expect(slideVisualPrompt("base", 1, 3)).toContain("Slide 2 of 3");
  });

  it("keeps video live and sizes it 9:16", () => {
    expect(parseVisualKind("video")).toBe("video");
    expect(isVisualKindLive("video")).toBe(true);
    expect(parseVisualAspect("nope")).toBe("4:5");
    expect(parseVisualAspect("1:1", "video")).toBe("9:16");
    expect(parseVisualAspect("16:9", "video")).toBe("16:9");
  });

  it("matches Studio revise reserve units", () => {
    expect(studioReviseReserveUnits({ rewriteText: true, rewriteVisual: false, platformCount: 1, slideCount: 4 })).toBe(2);
    expect(studioReviseReserveUnits({ rewriteText: false, rewriteVisual: true, platformCount: 2, slideCount: 4 })).toBe(4);
    expect(studioReviseReserveUnits({ rewriteText: true, rewriteVisual: true, platformCount: 2, slideCount: 4 })).toBe(8);
  });
});
