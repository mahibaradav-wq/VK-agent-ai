import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

import { createAuthService } from "@/modules/auth/auth-service";
import { decryptTokenWithMaterial, encryptTokenWithMaterial } from "@/server/crypto/token-cipher";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://localhost:3000");

describe("token encryption key rotation", () => {
  const previousKey = process.env.TOKEN_ENCRYPTION_KEY;
  const previousDb = process.env.DATABASE_URL;

  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    if (previousKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = previousKey;
    await prisma.$disconnect();
  });

  it("re-encrypts stored tokens on an isolated database and can roll back", async () => {
    const oldKey = "old-token-encryption-key-material-32";
    const newKey = "new-token-encryption-key-material-32";
    process.env.TOKEN_ENCRYPTION_KEY = oldKey;
    await prisma.socialAccount.deleteMany();
    await prisma.vkWatchCredential.deleteMany();
    await prisma.shopPartnerCredential.deleteMany();
    await prisma.workspaceAiConnection.deleteMany();
    await prisma.user.updateMany({ data: { totpSecretEncrypted: null } });
    const email = `rotate.${Date.now()}@example.test`;
    expect((await auth.register(email, "password123")).ok).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({
      where: { email },
      include: { memberships: true },
    });
    const workspaceId = user.memberships[0]!.workspaceId;
    const packed = encryptTokenWithMaterial("rotate-secret-token", oldKey);
    const account = await prisma.socialAccount.create({
      data: {
        workspaceId,
        platform: "telegram",
        displayName: "rotate",
        encryptedToken: packed,
      },
    });

    const rotate = spawnSync("npx", ["tsx", "scripts/rotate-token-encryption-key.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: previousDb ?? process.env.DATABASE_URL,
        TOKEN_ENCRYPTION_KEY: oldKey,
        NEW_TOKEN_ENCRYPTION_KEY: newKey,
        CONFIRM_ROTATE_TOKEN_KEY: "YES",
        ISOLATED_ROTATION: "YES",
        POLKA_REQUIRE_PROD_SECRETS: "",
      },
    });
    expect(rotate.status, rotate.stderr + rotate.stdout).toBe(0);

    const rotated = await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(decryptTokenWithMaterial(rotated.encryptedToken!, newKey)).toBe("rotate-secret-token");

    const rollback = spawnSync("npx", ["tsx", "scripts/rotate-token-encryption-key.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: previousDb ?? process.env.DATABASE_URL,
        TOKEN_ENCRYPTION_KEY: oldKey,
        NEW_TOKEN_ENCRYPTION_KEY: newKey,
        CONFIRM_ROTATE_TOKEN_KEY: "YES",
        ISOLATED_ROTATION: "YES",
        ROLLBACK_TOKEN_ROTATION: "YES",
      },
    });
    expect(rollback.status, rollback.stderr + rollback.stdout).toBe(0);
    const restored = await prisma.socialAccount.findUniqueOrThrow({ where: { id: account.id } });
    expect(decryptTokenWithMaterial(restored.encryptedToken!, oldKey)).toBe("rotate-secret-token");
  });

  it("refuses rotation against a non-local database URL", () => {
    const refused = spawnSync("npx", ["tsx", "scripts/rotate-token-encryption-key.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://polka:secret@db.example:5432/polka_social",
        TOKEN_ENCRYPTION_KEY: "old-token-encryption-key-material-32",
        NEW_TOKEN_ENCRYPTION_KEY: "new-token-encryption-key-material-32",
        CONFIRM_ROTATE_TOKEN_KEY: "YES",
        ISOLATED_ROTATION: "YES",
      },
    });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr + refused.stdout).toMatch(/local isolated database/);
  });
});
