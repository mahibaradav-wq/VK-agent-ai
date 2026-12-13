import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  mkdtemp: vi.fn(),
  readFile: vi.fn(),
  rm: vi.fn(),
  writeFile: vi.fn(),
}));

vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("node:fs/promises", () => ({
  mkdtemp: mocks.mkdtemp,
  readFile: mocks.readFile,
  rm: mocks.rm,
  writeFile: mocks.writeFile,
}));

import {
  encodeSlideshowMp4,
  runFfmpeg,
  VideoEncodingError,
  videoPixels,
} from "@/modules/ai/video-encode";

function mockChild() {
  const child = new EventEmitter() as EventEmitter & {
    kill: ReturnType<typeof vi.fn>;
  };
  child.kill = vi.fn(() => true);
  return child;
}

function mp4Bytes() {
  const bytes = new Uint8Array(32);
  bytes.set(Buffer.from("ftyp"), 4);
  return bytes;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  mocks.spawn.mockReset();
  mocks.mkdtemp.mockReset();
  mocks.readFile.mockReset();
  mocks.rm.mockReset();
  mocks.writeFile.mockReset();
  mocks.mkdtemp.mockResolvedValue("/tmp/polka-video-test");
  mocks.writeFile.mockResolvedValue(undefined);
  mocks.rm.mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("studio video encode", () => {
  it("sizes vertical clips to 720x1280", () => {
    expect(videoPixels("9:16")).toEqual({ width: 720, height: 1280 });
    expect(videoPixels("16:9")).toEqual({ width: 1280, height: 720 });
  });

  it("completes successfully when FFmpeg closes with code 0", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    const promise = runFfmpeg(["-version"]);
    child.emit("close", 0);

    await expect(promise).resolves.toBeUndefined();
    expect(mocks.spawn).toHaveBeenCalledWith("ffmpeg", ["-version"], {
      stdio: ["ignore", "ignore", "ignore"],
    });
  });

  it("handles synchronous ENOENT from spawn", async () => {
    const cause = Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" });
    mocks.spawn.mockImplementation(() => {
      throw cause;
    });

    await expect(runFfmpeg(["-version"])).rejects.toMatchObject({
      reason: "FFMPEG_MISSING",
      cause,
    });
  });

  it("handles synchronous spawn errors other than ENOENT as FFmpeg failure", async () => {
    const cause = Object.assign(new Error("spawn ffmpeg EACCES"), { code: "EACCES" });
    mocks.spawn.mockImplementation(() => {
      throw cause;
    });

    await expect(runFfmpeg(["-version"])).rejects.toMatchObject({
      reason: "FFMPEG_FAILED",
      cause,
    });
  });

  it("returns FFMPEG_MISSING for asynchronous ENOENT", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    const promise = runFfmpeg(["-version"]);

    const cause = Object.assign(new Error("missing"), { code: "ENOENT" });
    child.emit("error", cause);

    await expect(promise).rejects.toMatchObject({ reason: "FFMPEG_MISSING", cause });
  });

  it("returns FFMPEG_FAILED for asynchronous launch errors other than ENOENT", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    const promise = runFfmpeg(["-version"]);

    const cause = Object.assign(new Error("bad spawn"), { code: "EACCES" });
    child.emit("error", cause);

    await expect(promise).rejects.toMatchObject({ reason: "FFMPEG_FAILED", cause });
  });

  it("returns FFMPEG_FAILED for a non-zero close code", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    const promise = runFfmpeg(["-i", "input"]);
    child.emit("close", 8);

    await expect(promise).rejects.toMatchObject({ reason: "FFMPEG_FAILED" });
  });

  it("kills the process and rejects once on timeout", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    let resolveCount = 0;
    let rejectCount = 0;
    const promise = runFfmpeg(["-i", "input"]);
    void promise.then(
      () => { resolveCount += 1; },
      () => { rejectCount += 1; },
    );
    const rejection = expect(promise).rejects.toMatchObject({ reason: "ENCODE_TIMEOUT" });

    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(resolveCount).toBe(0);
    expect(rejectCount).toBe(1);

    child.emit("close", 1);
    child.emit("error", Object.assign(new Error("late"), { code: "ENOENT" }));
  });

  it("tries SIGTERM if SIGKILL cannot be delivered", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    child.kill.mockReturnValue(false);
    mocks.spawn.mockReturnValue(child);

    const promise = runFfmpeg(["-i", "input"]);
    const rejection = expect(promise).rejects.toMatchObject({ reason: "ENCODE_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    expect(child.kill).toHaveBeenNthCalledWith(1, "SIGKILL");
    expect(child.kill).toHaveBeenNthCalledWith(2, "SIGTERM");
  });

  it("settles only once after close followed by an error", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    let resolveCount = 0;
    let rejectCount = 0;
    const promise = runFfmpeg(["-i", "input"]);
    void promise.then(
      () => { resolveCount += 1; },
      () => { rejectCount += 1; },
    );

    child.emit("close", 3);
    child.emit("error", Object.assign(new Error("late"), { code: "ENOENT" }));
    child.emit("close", 0);

    await expect(promise).rejects.toBeInstanceOf(VideoEncodingError);
    await Promise.resolve();
    expect(resolveCount).toBe(0);
    expect(rejectCount).toBe(1);
  });

  it("does not repeat settlement for timeout and close race", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    const promise = runFfmpeg(["-i", "input"]);
    const rejection = expect(promise).rejects.toMatchObject({ reason: "ENCODE_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    child.emit("close", 0);
    child.emit("close", 7);
  });

  it("does not repeat settlement for timeout and error race", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    const promise = runFfmpeg(["-i", "input"]);
    const rejection = expect(promise).rejects.toMatchObject({ reason: "ENCODE_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;

    child.emit("error", Object.assign(new Error("late"), { code: "ENOENT" }));
  });

  it("classifies ENOENT while reading the output as invalid MP4", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    const cause = Object.assign(new Error("missing output"), { code: "ENOENT" });
    mocks.readFile.mockRejectedValue(cause);

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).rejects.toMatchObject({ reason: "INVALID_MP4", cause });
  });

  it("preserves EACCES when reading the output", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    const cause = Object.assign(new Error("permission denied"), { code: "EACCES" });
    mocks.readFile.mockRejectedValue(cause);

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).rejects.toBe(cause);
  });

  it("rejects wrong MIME output", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    mocks.readFile.mockResolvedValue(new Uint8Array(64));

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).rejects.toMatchObject({ reason: "INVALID_MP4" });
  });

  it("rejects empty MP4 and removes the temporary directory", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    mocks.readFile.mockResolvedValue(new Uint8Array());

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).rejects.toMatchObject({ reason: "INVALID_MP4" });
    expect(mocks.rm).toHaveBeenCalledWith("/tmp/polka-video-test", { recursive: true, force: true });
  });

  it("cleans temporary files after successful encoding", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    mocks.readFile.mockResolvedValue(mp4Bytes());

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).resolves.toBeInstanceOf(Uint8Array);
    expect(mocks.rm).toHaveBeenCalledWith("/tmp/polka-video-test", { recursive: true, force: true });
  });

  it("does not hide cleanup error after successful encoding", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    mocks.readFile.mockResolvedValue(mp4Bytes());
    const cleanupError = Object.assign(new Error("remove failed"), { code: "EACCES" });
    mocks.rm.mockRejectedValue(cleanupError);

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).rejects.toBe(cleanupError);
  });

  it("does not mask encoding error with cleanup error", async () => {
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);
    mocks.readFile.mockResolvedValue(new Uint8Array());
    mocks.rm.mockRejectedValue(Object.assign(new Error("remove failed"), { code: "EACCES" }));

    const promise = encodeSlideshowMp4({
      frames: [new Uint8Array([1, 2, 3])],
      seconds: 1,
      aspect: "9:16",
    });
    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalled());
    child.emit("close", 0);

    await expect(promise).rejects.toMatchObject({ reason: "INVALID_MP4" });
  });

  it("schedules a fallback SIGKILL after timeout", async () => {
    vi.useFakeTimers();
    const child = mockChild();
    mocks.spawn.mockReturnValue(child);

    const promise = runFfmpeg(["-i", "input"]);
    const rejection = expect(promise).rejects.toMatchObject({ reason: "ENCODE_TIMEOUT" });

    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    await vi.advanceTimersByTimeAsync(250);

    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    child.emit("close", 1);
  });
});
