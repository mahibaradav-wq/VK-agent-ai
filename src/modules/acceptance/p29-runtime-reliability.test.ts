import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { recoverPendingOverageSettlements } from "@/modules/ai/paid-settlement";
import { resolveSessionToken, stampTokenSessionVersion, type SessionTokenLike } from "@/modules/auth/session-token";
import { USAGE_METRICS } from "@/modules/billing/usage";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { inspectAcceptanceEnvironment } from "@/server/acceptance/env-guard";
import { prisma } from "@/server/db/prisma";

import { registerOwner } from "./helpers";

const ideas = createContentIdeaService(prisma);
const publish = createPlatformDraftPublishService(prisma);

describe("P2.9 runtime reliability", () => {
  it("acceptance environment stays local and live flags stay off", () => {
    const report = inspectAcceptanceEnvironment({
      DATABASE_URL: "postgresql://polka:polka_dev_password@localhost:5432/polka_social",
      AUTH_SECRET: "acceptance-local-secret-not-for-production-32",
      SOCIAL_PUBLISH_LIVE: "false",
      AI_LIVE_ENABLED: "false",
      STORAGE_DRIVER: "local",
      LOCAL_STORAGE_DIR: "./data/media",
    });
    expect(report.ok).toBe(true);
    expect(
      inspectAcceptanceEnvironment({
        DATABASE_URL: "postgresql://polka:polka_dev_password@localhost:5432/polka_social",
        SOCIAL_PUBLISH_LIVE: "true",
      }).ok,
    ).toBe(false);
  });

  it("duplicate enqueue stays idempotent and concurrent draft saves do not mix platforms", async () => {
    const owner = await registerOwner("p29-runtime");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "P29 runtime",
      brief: "duplicate and concurrent",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    const telegram = idea.drafts.find((draft) => draft.platform === "telegram")!;

    const first = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    const duplicate = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, vk.id);
    expect(duplicate.id).toBe(first.id);

    await Promise.all([
      ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
        title: "VK concurrent",
        body: "vk-body",
      }),
      ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, telegram.id, {
        title: "TG concurrent",
        body: "tg-body",
      }),
    ]);

    const loaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const vkVersion = ideas.getCurrentVersion(loaded.drafts.find((draft) => draft.platform === "vk")!);
    const tgVersion = ideas.getCurrentVersion(loaded.drafts.find((draft) => draft.platform === "telegram")!);
    expect(vkVersion?.title).toBe("VK concurrent");
    expect(tgVersion?.title).toBe("TG concurrent");
    expect(vkVersion?.body).toBe("vk-body");
    expect(tgVersion?.body).toBe("tg-body");
  });

  it("orphaned settlement spool does not stay in the active recovery set", async () => {
    const spoolDir = await mkdtemp(path.join(os.tmpdir(), "p29-spool-"));
    const settlementId = `p29runtime${Date.now()}`;
    await writeFile(
      path.join(spoolDir, `${settlementId}.json`),
      JSON.stringify({
        version: 1,
        settlementId,
        workspaceId: "missingworkspacep29runtime",
        metric: USAGE_METRICS.ai,
        periodStart: new Date().toISOString(),
        overage: 1,
        attempts: 1,
        lastError: "gone",
        sourceError: null,
      }),
      { mode: 0o600 },
    );
    const summary = await recoverPendingOverageSettlements(prisma, { spoolDir });
    expect(summary.failed).toBe(0);
    expect(summary.skipped).toBe(1);
    expect(await readdir(spoolDir)).toEqual(["orphaned"]);
  });

  it("database health query succeeds against the isolated acceptance database", async () => {
    const rows = await prisma.$queryRaw<Array<{ ok: number }>>`SELECT 1 as ok`;
    expect(rows[0]?.ok).toBe(1);
  });

  it("forced logout increment invalidates the previous JWT sessionVersion", async () => {
    const owner = await registerOwner("p29-logout");
    const before = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const oldJwt = stampTokenSessionVersion({} as SessionTokenLike, {
      id: before.id,
      sessionVersion: before.sessionVersion,
    });
    await prisma.user.update({
      where: { id: owner.userId },
      data: { sessionVersion: { increment: 1 } },
    });
    const after = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(resolveSessionToken(oldJwt, after.sessionVersion)).toEqual({});
  });

  it("restoring an earlier draft version returns the previous title and body", async () => {
    const owner = await registerOwner("p29-restore");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "P29 restore",
      brief: "version restore",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;
    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
      title: "v-first",
      body: "body-first",
    });
    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, {
      title: "v-second",
      body: "body-second",
    });
    const restored = await ideas.restoreVersion(owner.userId, owner.workspaceId, owner.projectId, vk.id, 2);
    expect(restored.title).toBe("v-first");
    expect(restored.body).toBe("body-first");
    expect(restored.promptKind).toBe("restore:v2");
  });
});
