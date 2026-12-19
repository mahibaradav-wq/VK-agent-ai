import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AccessError } from "@/modules/access/permissions";
import { detectMediaType } from "@/modules/media/file-validation";
import type { VisualAspect } from "@/modules/ai/visual";

const ENCODE_TIMEOUT_MS = 60_000;

export type VideoEncodingErrorReason =
  | "FFMPEG_MISSING"
  | "ENCODE_TIMEOUT"
  | "FFMPEG_FAILED"
  | "INVALID_MP4";

export class VideoEncodingError extends Error {
  constructor(public readonly reason: VideoEncodingErrorReason, cause?: unknown) {
    const messages: Record<VideoEncodingErrorReason, string> = {
      FFMPEG_MISSING: "Сервис видеокодирования недоступен.",
      ENCODE_TIMEOUT: "Кодирование ролика превысило допустимое время.",
      FFMPEG_FAILED: "FFmpeg завершил работу с ошибкой.",
      INVALID_MP4: "Сформирован некорректный или пустой MP4.",
    };
    super(messages[reason], cause === undefined ? undefined : { cause });
    this.name = "VideoEncodingError";
  }
}

export function videoPixels(aspect: VisualAspect) {
  return aspect === "16:9" ? { width: 1280, height: 720 } : { width: 720, height: 1280 };
}

function ffmpegBin() {
  return process.env.FFMPEG_PATH?.trim() || "ffmpeg";
}

export function runFfmpeg(args: string[]) {
  return new Promise<void>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(ffmpegBin(), args, { stdio: ["ignore", "ignore", "ignore"] });
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      reject(
        code === "ENOENT"
          ? new VideoEncodingError("FFMPEG_MISSING", error)
          : new VideoEncodingError("FFMPEG_FAILED", error),
      );
      return;
    }

    let settled = false;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      let killSucceeded = false;
      try {
        killSucceeded = child.kill("SIGKILL") === true;
      } catch {
        killSucceeded = false;
      }
      if (!killSucceeded) {
        try {
          killSucceeded = child.kill("SIGTERM") === true;
        } catch {
          killSucceeded = false;
        }
      }

      escalationTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Процесс уже завершён или недоступен для сигнализации.
        }
      }, 250);

      reject(
        new VideoEncodingError(
          "ENCODE_TIMEOUT",
          killSucceeded ? undefined : new Error("FFmpeg process could not be terminated"),
        ),
      );
    }, ENCODE_TIMEOUT_MS);

    child.once("error", (error) => {
      if (escalationTimer) clearTimeout(escalationTimer);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const code = typeof error === "object" && error && "code" in error ? error.code : undefined;
      reject(
        code === "ENOENT"
          ? new VideoEncodingError("FFMPEG_MISSING", error)
          : new VideoEncodingError("FFMPEG_FAILED", error),
      );
    });

    child.once("close", (code) => {
      if (escalationTimer) clearTimeout(escalationTimer);
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve();
      } else {
        reject(new VideoEncodingError("FFMPEG_FAILED"));
      }
    });
  });
}

function extensionForFrame(bytes: Uint8Array) {
  const mime = detectMediaType(bytes);
  if (mime === "image/jpeg") {
    return "jpg";
  }
  if (mime === "image/webp") {
    return "webp";
  }
  if (mime === "image/gif") {
    return "gif";
  }
  return "png";
}

export async function encodeSlideshowMp4(input: {
  frames: Uint8Array[];
  seconds: number;
  aspect: VisualAspect;
}): Promise<Uint8Array> {
  if (input.frames.length < 1) {
    throw new AccessError(400, "Для ролика нужен хотя бы один кадр.");
  }
  const { width, height } = videoPixels(input.aspect);
  const duration = Math.max(0.5, input.seconds / input.frames.length);
  const dir = await mkdtemp(join(tmpdir(), "polka-video-"));
  const output = join(dir, "clip.mp4");
  const listPath = join(dir, "list.txt");
  let hasPrimaryError = false;
  let primaryError: unknown;
  let result: Uint8Array | undefined;
  try {
    const lines: string[] = [];
    let lastFile = "";
    for (const [index, frame] of input.frames.entries()) {
      const file = join(dir, `frame-${index}.${extensionForFrame(frame)}`);
      await writeFile(file, frame);
      lastFile = file;
      lines.push(`file '${file.replaceAll("'", "'\\''")}'`);
      lines.push(`duration ${duration.toFixed(3)}`);
    }
    lines.push(`file '${lastFile.replaceAll("'", "'\\''")}'`);
    await writeFile(listPath, `${lines.join("\n")}\n`);
    await runFfmpeg([
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listPath,
      "-vf",
      `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=0xF3EEE5,fps=30,format=yuv420p`,
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-an",
      output,
    ]);
    let bytes: Uint8Array;
    try {
      bytes = await readFile(output);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
      if (code === "ENOENT") {
        throw new VideoEncodingError("INVALID_MP4", error);
      }
      throw error;
    }
    if (bytes.byteLength < 32 || detectMediaType(bytes) !== "video/mp4") {
      throw new VideoEncodingError("INVALID_MP4");
    }
    result = new Uint8Array(bytes);
  } catch (error) {
    hasPrimaryError = true;
    primaryError = error;
  }

  try {
    await rm(dir, { recursive: true, force: true });
  } catch (cleanupError) {
    if (!hasPrimaryError) {
      throw cleanupError;
    }
  }

  if (hasPrimaryError) {
    throw primaryError;
  }
  return result as Uint8Array;
}
