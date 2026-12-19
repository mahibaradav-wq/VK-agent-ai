import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AccessError } from "@/modules/access/permissions";
import { createAuthService } from "@/modules/auth/auth-service";
import { createMediaService } from "@/modules/media/media-service";
import { createProjectService } from "@/modules/projects/project-service";
import { createWatchService } from "@/modules/watch/watch-service";
import { prisma } from "@/server/db/prisma";
import { createLocalStorage } from "@/server/storage/local-storage";
import type { VkApiResult, VkTransport } from "@/server/social/vk-api";

const auth = createAuthService(prisma, "http://localhost:3000");
const projects = createProjectService(prisma);
const VK_TOKEN = `vk1.a.${"B".repeat(80)}`;

function email(label: string) {
  return `${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
}

async function expectAccess(promise: Promise<unknown>, status: 403 | 404, message: RegExp) {
  const error = await promise.then(
    () => {
      throw new Error("expected AccessError");
    },
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(AccessError);
  expect(error).toMatchObject({ status, message: expect.stringMatching(message) });
}

async function registerOwner(label: string) {
  const address = email(label);
  const result = await auth.register(address, "password123");
  expect(result.ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({
    where: { email: address },
    include: { memberships: true },
  });
  const workspaceId = user.memberships[0]?.workspaceId ?? "";
  const project = await projects.create(user.id, workspaceId, { name: `Проект ${label}` });
  return { userId: user.id, workspaceId, projectId: project.id };
}

function scriptedVk(
  handlers: Record<string, VkApiResult<unknown> | ((params: Record<string, string | number>) => VkApiResult<unknown>)>,
): VkTransport {
  return {
    async call(_token, method, params = {}) {
      const handler = handlers[method];
      if (!handler) {
        return { ok: false, error_code: 3, error_msg: `unexpected ${method}` };
      }
      return typeof handler === "function" ? handler(params) : handler;
    },
  };
}

describe("VK Watch and MediaAsset project isolation", () => {
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  let storageDir = "";

  beforeAll(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = "project-isolation-tests";
    await prisma.$connect();
    storageDir = await mkdtemp(path.join(os.tmpdir(), "polka-iso-media-"));
  });

  afterAll(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    await prisma.$disconnect();
  });

  it("keeps VK credentials and communities separate per project in one workspace", async () => {
    const owner = await registerOwner("iso-vk");
    const projectB = await projects.create(owner.userId, owner.workspaceId, { name: "Клуб B" });
    const vk = scriptedVk({
      "groups.getById": { ok: true, response: { groups: [{ id: 1, name: "G", type: "group", screen_name: "club1" }] } },
      "wall.get": { ok: true, response: { count: 0, items: [] } },
    });
    const watch = createWatchService(prisma, { vk });

    await watch.connectToken(owner.userId, owner.workspaceId, owner.projectId, { token: VK_TOKEN });
    await watch.addCommunity(owner.userId, owner.workspaceId, owner.projectId, "https://vk.com/club1");

    const foreignCredential = await watch.credential(owner.userId, owner.workspaceId, projectB.id);
    expect(foreignCredential.connected).toBe(false);
    expect(await watch.listCommunities(owner.userId, owner.workspaceId, projectB.id)).toEqual([]);
    expect(await watch.listCommunities(owner.userId, owner.workspaceId, owner.projectId)).toHaveLength(1);
  });

  it("rejects media reads when projectId is spoofed inside the same workspace", async () => {
    const owner = await registerOwner("iso-media");
    const projectB = await projects.create(owner.userId, owner.workspaceId, { name: "Медиа B" });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    const media = createMediaService(prisma, createLocalStorage(storageDir));
    const asset = await media.upload(owner.userId, owner.workspaceId, owner.projectId, {
      filename: "cover.png",
      declaredType: "image/png",
      bytes: png,
    });
    await expectAccess(media.get(owner.userId, owner.workspaceId, projectB.id, asset.id), 403, /другому проекту/);
    expect(await media.list(owner.userId, owner.workspaceId, owner.projectId)).toHaveLength(1);
    expect(await media.list(owner.userId, owner.workspaceId, projectB.id)).toHaveLength(0);
  });
});