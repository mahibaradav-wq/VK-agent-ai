import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { hasPermission } from "@/modules/access/permissions";
import { mailboxToken } from "@/lib/mailbox-url";
import { createAuthService } from "@/modules/auth/auth-service";
import {
  resolveSessionToken,
  stampTokenSessionVersion,
  type SessionTokenLike,
} from "@/modules/auth/session-token";
import { validateMediaFile } from "@/modules/media/file-validation";
import { createMediaService } from "@/modules/media/media-service";
import { createContentIdeaService } from "@/modules/studio/content-idea-service";
import { createPlatformDraftPublishService } from "@/modules/studio/platform-draft-publish-service";
import { prisma } from "@/server/db/prisma";
import { inspectAcceptanceEnvironment } from "@/server/acceptance/env-guard";
import { assertNoSecretLeak, redactDiagnosticSecrets } from "@/server/security/secrets";
import { createDefaultDraftAdapters } from "@/server/social/create-draft-adapters";
import { createLocalStorage } from "@/server/storage/local-storage";

import { addMember, expectAccess, PNG_1X1, registerOwner } from "./helpers";

const ideas = createContentIdeaService(prisma);
const auth = createAuthService(prisma, "http://127.0.0.1:3000");

describe("P2.8 security acceptance", () => {
  it("enforces RBAC, workspace isolation, project isolation, and media IDOR protection", async () => {
    expect(hasPermission("Viewer", "post.update")).toBe(false);
    expect(hasPermission("Editor", "post.update")).toBe(true);
    expect(hasPermission("Viewer", "media.upload")).toBe(false);

    const owner = await registerOwner("sec-owner");
    const stranger = await registerOwner("sec-stranger");
    const viewer = await addMember(owner.workspaceId, "Viewer", "sec-viewer");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Секрет идеи",
      brief: "изоляция",
    });
    const vk = idea.drafts.find((draft) => draft.platform === "vk")!;

    await expectAccess(ideas.getIdea(stranger.userId, owner.workspaceId, owner.projectId, idea.id), 404);
    await expectAccess(
      ideas.updateDraftVersion(viewer.userId, owner.workspaceId, owner.projectId, vk.id, {
        title: "hack",
        body: "hack",
      }),
      403,
    );
    await expectAccess(ideas.getIdea(owner.userId, owner.workspaceId, stranger.projectId, idea.id), 403);

    const otherProject = await prisma.project.create({
      data: { workspaceId: owner.workspaceId, name: "Другой проект", color: "#111111" },
    });
    const root = await mkdtemp(path.join(os.tmpdir(), "p28-sec-"));
    const media = createMediaService(prisma, createLocalStorage(root));
    const foreign = await media.upload(owner.userId, owner.workspaceId, otherProject.id, {
      filename: "pixel.png",
      declaredType: "image/png",
      bytes: PNG_1X1,
    });
    await expectAccess(media.assertReadable(owner.userId, owner.workspaceId, owner.projectId, foreign.id), 403);
    await expectAccess(
      ideas.attachMedia(owner.userId, owner.workspaceId, owner.projectId, vk.id, [foreign.id]),
      403,
    );
    await expectAccess(media.assertReadable(stranger.userId, stranger.workspaceId, stranger.projectId, foreign.id), 403);
  });

  it("rejects unsafe files, invalid platform payloads stay platform-scoped, and duplicate jobs stay idempotent", async () => {
    expect(() =>
      validateMediaFile({
        bytes: Buffer.from("<!doctype html><script>alert(1)</script>"),
        filename: "shot.png",
        declaredType: "image/png",
      }),
    ).toThrow(/не поддерживается/);

    const owner = await registerOwner("sec-files");
    const idea = await ideas.createIdea(owner.userId, owner.workspaceId, owner.projectId, {
      title: "Файлы",
      brief: "валидация",
    });
    const zen = idea.drafts.find((draft) => draft.platform === "zen")!;
    await ideas.updateDraftVersion(owner.userId, owner.workspaceId, owner.projectId, zen.id, {
      title: "zen",
      body: "zen body",
      bodyJson: { kind: "vk_wall_post", hashtags: ["#nope"] },
    });
    const loaded = await ideas.getIdea(owner.userId, owner.workspaceId, owner.projectId, idea.id);
    const current = ideas.getCurrentVersion(loaded.drafts.find((draft) => draft.platform === "zen")!)!;
    expect(current.bodyJson).toMatch(/zen_article/);
    expect(current.bodyJson).not.toMatch(/vk_wall_post/);

    const publish = createPlatformDraftPublishService(prisma, createDefaultDraftAdapters());
    const first = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, zen.id);
    const second = await publish.enqueue(owner.userId, owner.workspaceId, owner.projectId, zen.id);
    expect(second.id).toBe(first.id);
    await Promise.all([publish.processJob(first.id), publish.processJob(first.id)]);
    expect(await prisma.platformDraftPublishJob.count({ where: { draftId: zen.id } })).toBe(1);
  });

  it("invalidates sessions after password reset and refuses unsafe acceptance configuration", async () => {
    const owner = await registerOwner("sec-session");
    const mail = await prisma.devMailMessage.findFirst({
      where: { to: owner.address, kind: "verify_email" },
      orderBy: { createdAt: "desc" },
    });
    if (mail) {
      await auth.verifyEmail(mailboxToken(mail.url));
    }
    const before = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const oldJwt = stampTokenSessionVersion({} as SessionTokenLike, {
      id: before.id,
      sessionVersion: before.sessionVersion,
    });
    await auth.requestPasswordReset(owner.address);
    const resetMail = await prisma.devMailMessage.findFirstOrThrow({
      where: { to: owner.address, kind: "reset_password" },
      orderBy: { createdAt: "desc" },
    });
    expect((await auth.resetPassword(mailboxToken(resetMail.url), "newpassword123")).ok).toBe(true);
    const after = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(resolveSessionToken(oldJwt, after.sessionVersion)).toEqual({});

    expect(
      inspectAcceptanceEnvironment({
        DATABASE_URL: "postgresql://polka:polka_dev_password@localhost:5432/polka_social",
        SOCIAL_PUBLISH_LIVE: "true",
      }).ok,
    ).toBe(false);

    const leaked = "Authorization Bearer abcdefgh12345678 AUTH_SECRET=super-secret-value";
    expect(() => assertNoSecretLeak("ok")).not.toThrow();
    expect(redactDiagnosticSecrets(leaked)).not.toMatch(/super-secret-value|abcdefgh12345678/);
  });
});
