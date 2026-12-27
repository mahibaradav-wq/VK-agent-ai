import { PrismaClient } from "@prisma/client";

import {
  decryptToken,
  decryptTokenWithMaterial,
  encryptTokenWithMaterial,
} from "../src/server/crypto/token-cipher";

type Target = {
  tableName: string;
  fieldName: "encryptedToken" | "encryptedApiKey" | "totpSecretEncrypted";
  id: string;
  packed: string | null;
};

function required(name: string) {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required.`);
  }
  return value;
}

function refuseProduction() {
  const url = process.env.DATABASE_URL ?? "";
  if (process.env.POLKA_REQUIRE_PROD_SECRETS === "true") {
    throw new Error("Refusing token key rotation while POLKA_REQUIRE_PROD_SECRETS=true.");
  }
  if (process.env.CONFIRM_ROTATE_TOKEN_KEY !== "YES" || process.env.ISOLATED_ROTATION !== "YES") {
    throw new Error("Set CONFIRM_ROTATE_TOKEN_KEY=YES and ISOLATED_ROTATION=YES.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("DATABASE_URL is missing or invalid.");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)) {
    throw new Error("Token key rotation is allowed only against a local isolated database.");
  }
}

type RotationScope = Record<string, string[]>;

function testRotationScope(): RotationScope | null {
  const raw = process.env.ROTATION_TEST_SCOPE;
  if (!raw) return null;
  if (process.env.NODE_ENV !== "test") {
    throw new Error("ROTATION_TEST_SCOPE is allowed only when NODE_ENV=test.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("ROTATION_TEST_SCOPE must be valid JSON.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("ROTATION_TEST_SCOPE must be an object of table names to row id arrays.");
  }
  for (const [table, ids] of Object.entries(parsed)) {
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !id)) {
      throw new Error(`Invalid ROTATION_TEST_SCOPE entry for ${table}.`);
    }
  }
  return parsed as RotationScope;
}

async function loadTargets(prisma: PrismaClient): Promise<Target[]> {
  const scope = testRotationScope();
  const [social, watch, shops, ai, users] = await Promise.all([
    prisma.socialAccount.findMany({ select: { id: true, encryptedToken: true } }),
    prisma.vkWatchCredential.findMany({ select: { id: true, encryptedToken: true } }),
    prisma.shopPartnerCredential.findMany({ select: { id: true, encryptedToken: true } }),
    prisma.workspaceAiConnection.findMany({ select: { id: true, encryptedApiKey: true } }),
    prisma.user.findMany({ select: { id: true, totpSecretEncrypted: true } }),
  ]);
  const targets: Target[] = [
    ...social.map((row) => ({
      tableName: "SocialAccount",
      fieldName: "encryptedToken" as const,
      id: row.id,
      packed: row.encryptedToken,
    })),
    ...watch.map((row) => ({
      tableName: "VkWatchCredential",
      fieldName: "encryptedToken" as const,
      id: row.id,
      packed: row.encryptedToken,
    })),
    ...shops.map((row) => ({
      tableName: "ShopPartnerCredential",
      fieldName: "encryptedToken" as const,
      id: row.id,
      packed: row.encryptedToken,
    })),
    ...ai.map((row) => ({
      tableName: "WorkspaceAiConnection",
      fieldName: "encryptedApiKey" as const,
      id: row.id,
      packed: row.encryptedApiKey,
    })),
    ...users.map((row) => ({
      tableName: "User",
      fieldName: "totpSecretEncrypted" as const,
      id: row.id,
      packed: row.totpSecretEncrypted,
    })),
  ].filter((row) => Boolean(row.packed));
  if (!scope) return targets;
  return targets.filter((target) => scope[target.tableName]?.includes(target.id));
}

function backupScopeWhere(targets: Target[]) {
  return {
    OR: targets.map((target) => ({
      tableName: target.tableName,
      rowId: target.id,
      fieldName: target.fieldName,
    })),
  };
}

async function readPacked(prisma: PrismaClient, target: Target): Promise<string | null> {
  if (target.tableName === "SocialAccount") {
    return (await prisma.socialAccount.findUnique({ where: { id: target.id }, select: { encryptedToken: true } }))?.encryptedToken ?? null;
  }
  if (target.tableName === "VkWatchCredential") {
    return (await prisma.vkWatchCredential.findUnique({ where: { id: target.id }, select: { encryptedToken: true } }))?.encryptedToken ?? null;
  }
  if (target.tableName === "ShopPartnerCredential") {
    return (await prisma.shopPartnerCredential.findUnique({ where: { id: target.id }, select: { encryptedToken: true } }))?.encryptedToken ?? null;
  }
  if (target.tableName === "WorkspaceAiConnection") {
    return (await prisma.workspaceAiConnection.findUnique({ where: { id: target.id }, select: { encryptedApiKey: true } }))?.encryptedApiKey ?? null;
  }
  return (await prisma.user.findUnique({ where: { id: target.id }, select: { totpSecretEncrypted: true } }))?.totpSecretEncrypted ?? null;
}

async function writePacked(prisma: PrismaClient, target: Target, packed: string | null) {
  if (target.tableName === "SocialAccount") {
    await prisma.socialAccount.update({ where: { id: target.id }, data: { encryptedToken: packed } });
    return;
  }
  if (target.tableName === "VkWatchCredential") {
    await prisma.vkWatchCredential.update({ where: { id: target.id }, data: { encryptedToken: packed ?? "" } });
    return;
  }
  if (target.tableName === "ShopPartnerCredential") {
    await prisma.shopPartnerCredential.update({ where: { id: target.id }, data: { encryptedToken: packed ?? "" } });
    return;
  }
  if (target.tableName === "WorkspaceAiConnection") {
    await prisma.workspaceAiConnection.update({
      where: { id: target.id },
      data: { encryptedApiKey: packed ?? "" },
    });
    return;
  }
  await prisma.user.update({ where: { id: target.id }, data: { totpSecretEncrypted: packed } });
}

async function rotate() {
  refuseProduction();
  const oldKey = required("TOKEN_ENCRYPTION_KEY");
  const newKey = required("NEW_TOKEN_ENCRYPTION_KEY");
  if (oldKey === newKey) {
    throw new Error("NEW_TOKEN_ENCRYPTION_KEY must differ from TOKEN_ENCRYPTION_KEY.");
  }
  if (newKey.length < 32) {
    throw new Error("NEW_TOKEN_ENCRYPTION_KEY must contain at least 32 characters.");
  }

  const prisma = new PrismaClient();
  const rollback = process.env.ROLLBACK_TOKEN_ROTATION === "YES";
  try {
    if (rollback) {
      const scope = testRotationScope();
      const backups = await prisma.tokenRotationBackup.findMany(
        scope
          ? { where: { OR: Object.entries(scope).flatMap(([tableName, ids]) => ids.map((rowId) => ({ tableName, rowId }))) } }
          : undefined,
      );
      if (backups.length === 0) {
        throw new Error("No rotation backup rows to roll back.");
      }
      for (const row of backups) {
        await writePacked(
          prisma,
          {
            tableName: row.tableName,
            fieldName: row.fieldName as Target["fieldName"],
            id: row.rowId,
            packed: row.packed,
          },
          row.packed,
        );
      }
      console.info(`Rolled back ${backups.length} ciphertext rows. Keep TOKEN_ENCRYPTION_KEY unchanged until restart.`);
      return;
    }

    const targets = await loadTargets(prisma);
    let rotatedCount = 0;
    const scopeWhere = backupScopeWhere(targets);
    if (targets.length > 0) {
      await prisma.tokenRotationBackup.deleteMany({ where: scopeWhere });
    }
    for (const target of targets) {
      const packed = target.packed!;
      await prisma.tokenRotationBackup.create({
        data: {
          tableName: target.tableName,
          rowId: target.id,
          fieldName: target.fieldName,
          packed,
        },
      });
      process.env.TOKEN_ENCRYPTION_KEY = oldKey;
      const plaintext = decryptToken(packed);
      const next = encryptTokenWithMaterial(plaintext, newKey);
      if (decryptTokenWithMaterial(next, newKey) !== plaintext) {
        throw new Error(`Integrity check failed for ${target.tableName}:${target.id}`);
      }
      await writePacked(prisma, target, next);
      rotatedCount += 1;
      const failAfter = Number(process.env.ROTATION_FAIL_AFTER_WRITES ?? 0);
      if (failAfter > 0 && rotatedCount >= failAfter) {
        throw new Error(`Simulated rotation interruption after ${rotatedCount} writes.`);
      }
    }

    process.env.TOKEN_ENCRYPTION_KEY = newKey;
    process.env.TOKEN_ENCRYPTION_KEY_PREVIOUS = oldKey;
    for (const target of targets) {
      const fresh = await readPacked(prisma, target);
      if (!fresh) {
        throw new Error(`Rotated value disappeared for ${target.tableName}:${target.id}`);
      }
      const verified = decryptTokenWithMaterial(fresh, newKey);
      const original = decryptTokenWithMaterial(target.packed!, oldKey);
      if (verified !== original) {
        throw new Error(`Integrity check failed for ${target.tableName}:${target.id}`);
      }
    }
    console.info(
      `Re-encrypted ${targets.length} values. Switch TOKEN_ENCRYPTION_KEY, keep TOKEN_ENCRYPTION_KEY_PREVIOUS until readers restart, then drop the previous key.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

rotate().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "rotation failed");
  process.exit(1);
});
