import { describe, expect, it } from "vitest";

import { encodeSlideshowMp4 } from "@/modules/ai/video-encode";
import { detectMediaType } from "@/modules/media/file-validation";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const runRealFfmpeg = process.env.RUN_FFMPEG_INTEGRATION === "1";

(runRealFfmpeg ? describe : describe.skip)("real FFmpeg MP4 integration", () => {
  it("builds a real MP4 from ChatGPT stills", async () => {
    const bytes = await encodeSlideshowMp4({
      frames: [png, png],
      seconds: 4,
      aspect: "9:16",
    });
    expect(detectMediaType(bytes)).toBe("video/mp4");
    expect(bytes.byteLength).toBeGreaterThan(32);
  });
});
