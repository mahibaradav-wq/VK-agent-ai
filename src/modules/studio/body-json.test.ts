import { describe, expect, it } from "vitest";

import { defaultBodyJson, parseBodyJson } from "@/modules/studio/body-json";

describe("platform draft body json", () => {
  it("keeps a matching platform payload", () => {
    const parsed = parseBodyJson(
      JSON.stringify({ kind: "tiktok_short", script: "s", description: "d", hashtags: ["a"], coverAlt: "c" }),
      "tiktok",
    );
    expect(parsed).toMatchObject({ kind: "tiktok_short", script: "s" });
  });

  it("does not coerce invalid or foreign payloads to a VK body", () => {
    expect(parseBodyJson("{", "instagram")).toEqual(defaultBodyJson("instagram"));
    expect(parseBodyJson(JSON.stringify({ kind: "vk_wall_post", hashtags: [] }), "tiktok")).toEqual(
      defaultBodyJson("tiktok"),
    );
    expect(parseBodyJson("{}", "zen")).toEqual(defaultBodyJson("zen"));
  });
});
