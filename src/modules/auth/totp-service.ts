import { createHash } from "node:crypto";

import type { PrismaClient } from "@prisma/client";

import { decryptToken, encryptToken } from "@/server/crypto/token-cipher";
import { generateBackupCodes, generateTotpSecret, otpauthUrl, verifyTotp } from "@/server/crypto/totp";

function hashBackupCode(code: string) {
  return createHash("sha256").update(code.trim().toLowerCase()).digest("hex");
}

function parseBackupHashes(raw: string | null | undefined) {
  if (!raw) return [] as string[];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export function createTotpService(db: PrismaClient) {
  return {
    async status(userId: string) {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { totpEnabledAt: true },
      });
      return { enabled: Boolean(user?.totpEnabledAt) };
    },

    async beginSetup(userId: string, email: string) {
      const secret = generateTotpSecret();
      await db.user.update({
        where: { id: userId },
        data: {
          totpSecretEncrypted: encryptToken(secret),
          totpEnabledAt: null,
        },
      });
      return { secret, otpauthUrl: otpauthUrl(email, secret) };
    },

    async confirmSetup(userId: string, code: string) {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { totpSecretEncrypted: true },
      });
      if (!user?.totpSecretEncrypted) {
        return { ok: false as const, message: "Сначала создайте секрет TOTP." };
      }
      const secret = decryptToken(user.totpSecretEncrypted);
      if (!verifyTotp(secret, code)) {
        return { ok: false as const, message: "Неверный код подтверждения." };
      }
      const backupCodes = generateBackupCodes();
      await db.user.update({
        where: { id: userId },
        data: {
          totpEnabledAt: new Date(),
          totpBackupCodes: JSON.stringify(backupCodes.map(hashBackupCode)),
          sessionVersion: { increment: 1 },
        },
      });
      return { ok: true as const, backupCodes, message: "Двухфакторная защита включена." };
    },

    async disable(userId: string, passwordOk: boolean, code: string) {
      if (!passwordOk) {
        return { ok: false as const, message: "Неверный пароль." };
      }
      const verified = await this.verifyLoginCode(userId, code);
      if (!verified) {
        return { ok: false as const, message: "Неверный код TOTP или резервный код." };
      }
      await db.user.update({
        where: { id: userId },
        data: {
          totpSecretEncrypted: null,
          totpEnabledAt: null,
          totpBackupCodes: null,
          sessionVersion: { increment: 1 },
        },
      });
      return { ok: true as const, message: "Двухфакторная защита выключена." };
    },

    async isEnabled(userId: string) {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { totpEnabledAt: true, totpSecretEncrypted: true },
      });
      return Boolean(user?.totpEnabledAt && user.totpSecretEncrypted);
    },

    async verifyLoginCode(userId: string, code: string) {
      const user = await db.user.findUnique({
        where: { id: userId },
        select: { totpEnabledAt: true, totpSecretEncrypted: true, totpBackupCodes: true },
      });
      if (!user?.totpEnabledAt || !user.totpSecretEncrypted) {
        return true;
      }
      const secret = decryptToken(user.totpSecretEncrypted);
      if (verifyTotp(secret, code)) {
        return true;
      }
      const hashes = parseBackupHashes(user.totpBackupCodes);
      const hashed = hashBackupCode(code);
      const index = hashes.indexOf(hashed);
      if (index < 0) {
        return false;
      }
      hashes.splice(index, 1);
      await db.user.update({
        where: { id: userId },
        data: { totpBackupCodes: JSON.stringify(hashes) },
      });
      return true;
    },
  };
}
