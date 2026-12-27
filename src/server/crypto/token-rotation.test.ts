import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

import { createAuthService } from "@/modules/auth/auth-service";
import { decryptTokenWithMaterial, encryptTokenWithMaterial } from "@/server/crypto/token-cipher";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://localhost:3000");

describe("token encryption key rotation", () => {
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  const previousDb = process.env.DATABASE_URL;
  const oldKey = "old-token-encryption-key-material-32";
  const newKey = "new-token-encryption-key-material-32";

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    await prisma.$disconnect();
  });

  async function createFixture(label: string) {
    const email = `rotate.${label}.${Date.now()}@example.test`;
    expect((await auth.register(email, "password123")).ok).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({
      where: { email },
      include: { memberships: true },
    });
    const workspaceId = user.memberships[0]!.workspaceId;
    const project = await prisma.project.findFirstOrThrow({ where: { workspaceId } });
    const secrets = {
      social: `social-${label}`,
      watch: `watch-${label}`,
      shop: `shop-${label}`,
      ai: `ai-${label}`,
      totp: `totp-${label}`,
    };
    const social = await prisma.socialAccount.create({
      data: {
        workspaceId,
        projectId: project.id,
        platform: "telegram",
        displayName: label,
        encryptedToken: encryptTokenWithMaterial(secrets.social, oldKey),
      },
    });
    const watch = await prisma.vkWatchCredential.create({
      data: {
        workspaceId,
        projectId: project.id,
        connectedById: user.id,
        encryptedToken: encryptTokenWithMaterial(secrets.watch, oldKey),
      },
    });
    const shop = await prisma.shopPartnerCredential.create({
      data: {
        workspaceId,
        projectId: project.id,
        connectedById: user.id,
        shop: "ozon",
        encryptedToken: encryptTokenWithMaterial(secrets.shop, oldKey),
      },
    });
    const ai = await prisma.workspaceAiConnection.create({
      data: {
        workspaceId,
        connectedById: user.id,
        provider: `test-${label}`,
        model: "test-model",
        encryptedApiKey: encryptTokenWithMaterial(secrets.ai, oldKey),
      },
    });
    await prisma.user.update({
      where: { id: user.id },
      data: { totpSecretEncrypted: encryptTokenWithMaterial(secrets.totp, oldKey) },
    });
    return { userId: user.id, social, watch, shop, ai, secrets };
  }

  function runRotation(fixture: Awaited<ReturnType<typeof createFixture>>, extra: Record<string, string> = {}) {
    return spawnSync("npx", ["tsx", "scripts/rotate-token-encryption-key.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: previousDb ?? process.env.DATABASE_URL,
        TOKEN_ENCRYPTION_KEY: oldKey,
        NEW_TOKEN_ENCRYPTION_KEY: newKey,
        CONFIRM_ROTATE_TOKEN_KEY: "YES",
        ISOLATED_ROTATION: "YES",
        POLKA_REQUIRE_PROD_SECRETS: "",
        NODE_ENV: "test",
        ROTATION_TEST_SCOPE: JSON.stringify({
          SocialAccount: [fixture?.social.id],
          VkWatchCredential: [fixture?.watch.id],
          ShopPartnerCredential: [fixture?.shop.id],
          WorkspaceAiConnection: [fixture?.ai.id],
          User: [fixture?.userId],
        }),
        ...extra,
      },
    });
  }

  async function expectFixtureKey(fixture: Awaited<ReturnType<typeof createFixture>>, key: string) {
    const [social, watch, shop, ai, user] = await Promise.all([
      prisma.socialAccount.findUniqueOrThrow({ where: { id: fixture.social.id } }),
      prisma.vkWatchCredential.findUniqueOrThrow({ where: { id: fixture.watch.id } }),
      prisma.shopPartnerCredential.findUniqueOrThrow({ where: { id: fixture.shop.id } }),
      prisma.workspaceAiConnection.findUniqueOrThrow({ where: { id: fixture.ai.id } }),
      prisma.user.findUniqueOrThrow({ where: { id: fixture.userId } }),
    ]);
    expect(decryptTokenWithMaterial(social.encryptedToken!, key)).toBe(fixture.secrets.social);
    expect(decryptTokenWithMaterial(watch.encryptedToken, key)).toBe(fixture.secrets.watch);
    expect(decryptTokenWithMaterial(shop.encryptedToken, key)).toBe(fixture.secrets.shop);
    expect(decryptTokenWithMaterial(ai.encryptedApiKey, key)).toBe(fixture.secrets.ai);
    expect(decryptTokenWithMaterial(user.totpSecretEncrypted!, key)).toBe(fixture.secrets.totp);
  }

  it("re-encrypts and verifies all five supported models, then rolls all values back", async () => {
    const fixture = await createFixture("all-models");
    const rotate = runRotation(fixture);
    expect(rotate.status, rotate.stderr + rotate.stdout).toBe(0);
    await expectFixtureKey(fixture, newKey);

    const rollback = runRotation(fixture, { ROLLBACK_TOKEN_ROTATION: "YES" });
    expect(rollback.status, rollback.stderr + rollback.stdout).toBe(0);
    await expectFixtureKey(fixture, oldKey);
  });

  it("restores every written row after an interruption partway through rotation", async () => {
    const fixture = await createFixture("partial");
    const interrupted = runRotation(fixture, { ROTATION_FAIL_AFTER_WRITES: "2" });
    expect(interrupted.status).not.toBe(0);
    expect(interrupted.stderr + interrupted.stdout).toMatch(/Simulated rotation interruption/);
    expect(
      await prisma.tokenRotationBackup.count({
        where: {
          OR: [
            { tableName: "SocialAccount", rowId: fixture.social.id },
            { tableName: "VkWatchCredential", rowId: fixture.watch.id },
            { tableName: "ShopPartnerCredential", rowId: fixture.shop.id },
            { tableName: "WorkspaceAiConnection", rowId: fixture.ai.id },
            { tableName: "User", rowId: fixture.userId },
          ],
        },
      }),
    ).toBe(2);

    const rollback = runRotation(fixture, { ROLLBACK_TOKEN_ROTATION: "YES" });
    expect(rollback.status, rollback.stderr + rollback.stdout).toBe(0);
    await expectFixtureKey(fixture, oldKey);
  });

  it("refuses rotation against a non-local database URL", () => {
    const refused = spawnSync("npx", ["tsx", "scripts/rotate-token-encryption-key.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://polka:secret@db.example:5432/polka_social",
        TOKEN_ENCRYPTION_KEY: oldKey,
        NEW_TOKEN_ENCRYPTION_KEY: newKey,
        CONFIRM_ROTATE_TOKEN_KEY: "YES",
        ISOLATED_ROTATION: "YES",
      },
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr + refused.stdout).toMatch(/local isolated database/);
  });
});
