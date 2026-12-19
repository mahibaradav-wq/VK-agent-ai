import { mkdtemp, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createLocalStorage } from "@/server/storage/local-storage";
import { createUnconfiguredStorage } from "@/server/storage/s3-storage";

describe("local storage path containment", () => {
  it("rejects path traversal on get and put", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-storage-"));
    const storage = createLocalStorage(root);
    await expect(storage.put("../escape.bin", Buffer.from("x"), "application/octet-stream")).rejects.toBeInstanceOf(
      AccessError,
    );
    await expect(storage.get("../escape.bin")).rejects.toBeInstanceOf(AccessError);
    await expect(storage.get(path.join(root, "outside"))).rejects.toBeInstanceOf(AccessError);
  });

  it("reads keys that stay inside the root", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-storage-"));
    const storage = createLocalStorage(root);
    await storage.put("ws/file.bin", Buffer.from("ok"), "application/octet-stream");
    await expect(storage.get("ws/file.bin")).resolves.toEqual(Buffer.from("ok"));
    await writeFile(path.join(root, "ws", "direct.bin"), "direct");
    await expect(storage.get("ws/direct.bin")).resolves.toEqual(Buffer.from("direct"));
  });

  it("deletes existing and missing objects idempotently", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-storage-delete-"));
    const storage = createLocalStorage(root);
    await storage.put("ws/file.bin", Buffer.from("ok"), "application/octet-stream");
    await expect(storage.delete?.("ws/file.bin")).resolves.toBeUndefined();
    await expect(storage.delete?.("ws/file.bin")).resolves.toBeUndefined();
    await expect(storage.get("ws/file.bin")).rejects.toBeInstanceOf(AccessError);
  });

  it("rejects traversal and symlink deletion", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "polka-storage-delete-"));
    const outside = await mkdtemp(path.join(os.tmpdir(), "polka-storage-outside-"));
    await writeFile(path.join(outside, "outside.bin"), "outside");
    const storage = createLocalStorage(root);
    await expect(storage.delete?.("../escape.bin")).rejects.toBeInstanceOf(AccessError);
    await symlink(outside, path.join(root, "linked"), "dir");
    await expect(storage.delete?.("linked/outside.bin")).rejects.toBeInstanceOf(AccessError);
  });

  it("rejects delete for unconfigured storage", async () => {
    const storage = createUnconfiguredStorage("S3");
    await expect(storage.delete?.("ws/file.bin")).rejects.toBeInstanceOf(AccessError);
  });
});
