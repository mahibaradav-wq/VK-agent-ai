import { createHash, randomBytes } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

import { createStarterProjectIfMissing } from "@/modules/projects/project-service";
import { isDevMailboxEnabled } from "@/server/mail/dev-mailbox";
import {
  createDevMailboxEmailAdapter,
  getEmailAdapter,
  type EmailNotificationAdapter,
} from "@/server/notifications";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_TTL_MS = 1000 * 60 * 60;

export function listedAdminEmails() {
  return (process.env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
}

export function isPublicRegistrationOpen() {
  return process.env.AUTH_ALLOW_PUBLIC_REGISTRATION === "true";
}

class ClosedRegistrationError extends Error {
  constructor() {
    super("Регистрация закрыта. Войдите или примите приглашение владельца.");
    this.name = "ClosedRegistrationError";
  }
}

export function shouldAutoVerifyEmail(email: string, existingUserCount: number) {
  if (isDevMailboxEnabled() || process.env.NODE_ENV !== "production") {
    return false;
  }
  if (listedAdminEmails().includes(email.trim().toLowerCase())) {
    return true;
  }
  return existingUserCount === 0;
}

function mailboxUrlIfEnabled() {
  return isDevMailboxEnabled() ? "/dev/mailbox" : undefined;
}

export type AuthServiceResult =
  | { ok: true; message: string; mailboxUrl?: string; email?: string }
  | { ok: false; message: string; email?: string };

export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function isValidEmail(email: string) {
  return EMAIL_RE.test(email);
}

export function createAuthService(
  db: PrismaClient,
  _siteUrl: string,
  options?: { email?: EmailNotificationAdapter },
) {
  // Prefer the DevMail stand when enabled so CI/local tests never depend on a
  // globally cached unconfigured adapter from getEmailAdapter().
  const mail =
    options?.email ??
    (isDevMailboxEnabled() ? createDevMailboxEmailAdapter(db) : getEmailAdapter());

  async function writeAudit(action: string, entityId: string, actorId?: string, details?: string) {
    await db.auditLog.create({
      data: {
        action,
        entityType: "user",
        entityId,
        actorId,
        details,
      },
    });
  }

  async function deliverAuthMail(message: {
    to: string;
    subject: string;
    body: string;
    url: string;
    kind: string;
  }) {
    if (!mail.ready) {
      return false;
    }
    await mail.send(message);
    return true;
  }

  return {
    async register(email: string, password: string): Promise<AuthServiceResult> {
      const normalizedEmail = email.trim().toLowerCase();

      if (!isValidEmail(normalizedEmail) || password.length < 8) {
        return { ok: false, message: "Проверьте email и пароль. Пароль должен содержать минимум 8 символов." };
      }

      const passwordHash = await bcrypt.hash(password, 12);
      const token = randomBytes(32).toString("hex");
      const workspaceName = `Рабочее пространство ${normalizedEmail.split("@")[0]}`;

      try {
        const user = await db.$transaction(async (tx) => {
          const existingCount = await tx.user.count();
          if (!isPublicRegistrationOpen() && existingCount > 0) {
            const invite = await tx.invitation.findFirst({
              where: {
                email: normalizedEmail,
                acceptedAt: null,
                expiresAt: { gt: new Date() },
              },
              select: { id: true },
            });
            if (!invite) {
              throw new ClosedRegistrationError();
            }
          }
          const autoVerify = shouldAutoVerifyEmail(normalizedEmail, existingCount);
          const created = await tx.user.create({
            data: {
              email: normalizedEmail,
              passwordHash,
              emailVerified: autoVerify ? new Date() : null,
              memberships: {
                create: {
                  role: "Owner",
                  workspace: {
                    create: { name: workspaceName },
                  },
                },
              },
            },
            include: { memberships: true },
          });
          const workspaceId = created.memberships[0]?.workspaceId;
          if (workspaceId) {
            await createStarterProjectIfMissing(tx, workspaceId, created.id);
          }

          if (!autoVerify) {
            await tx.verificationToken.create({
              data: {
                identifier: normalizedEmail,
                token: hashToken(token),
                expires: new Date(Date.now() + TOKEN_TTL_MS),
              },
            });
          }

          return { created, autoVerify, verifyToken: autoVerify ? null : token };
        });

        await writeAudit("REGISTER", user.created.id, user.created.id, normalizedEmail);

        if (user.autoVerify) {
          return {
            ok: true,
            message: "Аккаунт создан. Войдите в кабинет — подтверждение письма для первого владельца не требуется.",
            email: normalizedEmail,
          };
        }

        if (user.verifyToken) {
          await deliverAuthMail({
            to: normalizedEmail,
            subject: "Подтверждение email",
            body: isDevMailboxEnabled()
              ? "Откройте ссылку из локального почтового стенда, чтобы подтвердить адрес."
              : "Откройте ссылку из письма, чтобы подтвердить адрес.",
            url: `/verify-email?token=${user.verifyToken}`,
            kind: "verify_email",
          });
        }

        return {
          ok: true,
          message: isDevMailboxEnabled()
            ? "Аккаунт создан. Письмо не отправлялось во внешнюю почту. Ссылка подтверждения лежит в локальном почтовом стенде."
            : mail.ready
              ? "Аккаунт создан. Письмо с подтверждением отправлено на email."
              : "Аккаунт создан. Подтверждение email недоступно, пока не настроена почтовая отправка (EMAIL_API_* или AUTH_DEV_MAILBOX).",
          mailboxUrl: mailboxUrlIfEnabled(),
        };
      } catch (error) {
        if (error instanceof ClosedRegistrationError) {
          return { ok: false, message: error.message };
        }
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
          return { ok: false, message: "Этот email уже занят." };
        }
        throw error;
      }
    },

    async findMailboxUser(token: string) {
      if (!token) {
        return null;
      }
      const mail = await db.devMailMessage.findFirst({
        where: { kind: "verify_email", url: { contains: token } },
        orderBy: { createdAt: "desc" },
      });
      if (!mail) {
        return null;
      }
      return db.user.findUnique({ where: { email: mail.to } });
    },

    async inspectEmailToken(token: string) {
      if (!token) {
        return { status: "missing" as const, message: "Токен подтверждения отсутствует." };
      }
      const record = await db.verificationToken.findUnique({
        where: { token: hashToken(token) },
      });
      if (record && record.expires >= new Date()) {
        return {
          status: "pending" as const,
          email: record.identifier,
          message: "Нажмите кнопку ниже, чтобы подтвердить email и открыть вход.",
        };
      }
      const known = await this.findMailboxUser(token);
      if (known?.emailVerified) {
        return {
          status: "already" as const,
          email: known.email,
          message: "Email уже подтверждён. Войдите в кабинет.",
        };
      }
      if (record && record.expires < new Date()) {
        return {
          status: "expired" as const,
          email: record.identifier,
          message: "Ссылка устарела. Запросите новое письмо подтверждения.",
        };
      }
      return {
        status: "invalid" as const,
        email: known?.email,
        message: "Токен подтверждения недействителен или уже использован. Если почтовый стенд только что открывался, войдите — адрес мог подтвердиться заранее.",
      };
    },

    async verifyEmail(token: string): Promise<AuthServiceResult> {
      const inspected = await this.inspectEmailToken(token);
      if (inspected.status === "already" && inspected.email) {
        return { ok: true, message: inspected.message, email: inspected.email };
      }
      if (inspected.status !== "pending" || !inspected.email) {
        return { ok: false, message: inspected.message, ...(inspected.email ? { email: inspected.email } : {}) };
      }

      const record = await db.verificationToken.findUnique({
        where: { token: hashToken(token) },
      });
      if (!record || record.expires < new Date()) {
        return { ok: false, message: "Токен подтверждения недействителен или просрочен." };
      }

      const user = await db.user.update({
        where: { email: record.identifier },
        data: { emailVerified: new Date() },
      });

      await db.verificationToken.delete({
        where: { identifier_token: { identifier: record.identifier, token: record.token } },
      });
      await writeAudit("VERIFY_EMAIL", user.id, user.id);

      return { ok: true, message: "Email подтверждён. Войдите в кабинет.", email: user.email };
    },

    async resendVerification(email: string): Promise<AuthServiceResult> {
      const normalizedEmail = email.trim().toLowerCase();
      if (!isValidEmail(normalizedEmail)) {
        return { ok: false, message: "Укажите корректный email." };
      }
      const user = await db.user.findUnique({ where: { email: normalizedEmail } });
      if (!user) {
        return {
          ok: true,
          message: isDevMailboxEnabled()
            ? "Если аккаунт существует, новое письмо появится в локальном почтовом стенде."
            : "Если аккаунт существует, новое письмо будет отправлено, когда настроена почта.",
          mailboxUrl: mailboxUrlIfEnabled(),
        };
      }
      if (user.emailVerified) {
        return { ok: true, message: "Email уже подтверждён. Войдите в кабинет.", email: user.email };
      }
      const token = randomBytes(32).toString("hex");
      await db.$transaction([
        db.verificationToken.deleteMany({ where: { identifier: normalizedEmail } }),
        db.verificationToken.create({
          data: {
            identifier: normalizedEmail,
            token: hashToken(token),
            expires: new Date(Date.now() + TOKEN_TTL_MS),
          },
        }),
      ]);
      await deliverAuthMail({
        to: normalizedEmail,
        subject: "Подтверждение email",
        body: isDevMailboxEnabled()
          ? "Откройте ссылку из локального почтового стенда, чтобы подтвердить адрес."
          : "Откройте ссылку из письма, чтобы подтвердить адрес.",
        url: `/verify-email?token=${token}`,
        kind: "verify_email",
      });
      return {
        ok: true,
        message: isDevMailboxEnabled()
          ? "Новое письмо подтверждения лежит в локальном почтовом стенде."
          : mail.ready
            ? "Новое письмо подтверждения отправлено на email."
            : "Новое письмо подтверждения не отправлено: почтовая отправка на рабочем сайте не настроена.",
        mailboxUrl: mailboxUrlIfEnabled(),
        email: normalizedEmail,
      };
    },

    async requestPasswordReset(address: string): Promise<AuthServiceResult> {
      const normalizedEmail = address.trim().toLowerCase();

      if (!isValidEmail(normalizedEmail)) {
        return { ok: false, message: "Укажите корректный email." };
      }

      const user = await db.user.findUnique({ where: { email: normalizedEmail } });

      if (user) {
        const token = randomBytes(32).toString("hex");
        await db.passwordResetToken.create({
          data: {
            userId: user.id,
            tokenHash: hashToken(token),
            expires: new Date(Date.now() + TOKEN_TTL_MS),
          },
        });
        await deliverAuthMail({
          to: normalizedEmail,
          subject: "Сброс пароля",
          body: isDevMailboxEnabled()
            ? "Откройте ссылку из локального почтового стенда, чтобы задать новый пароль."
            : "Откройте ссылку из письма, чтобы задать новый пароль.",
          url: `/reset-password?token=${token}`,
          kind: "reset_password",
        });
        await writeAudit("REQUEST_PASSWORD_RESET", user.id, user.id);
      }

      return {
        ok: true,
        message: isDevMailboxEnabled()
          ? "Письмо не отправлялось во внешнюю почту. Если аккаунт существует, ссылка появилась в локальном почтовом стенде."
          : mail.ready
            ? "Если аккаунт существует, ссылка сброса отправлена на email."
            : "Если аккаунт существует, ссылка сброса будет отправлена, когда настроена почта (EMAIL_API_*).",
        mailboxUrl: mailboxUrlIfEnabled(),
      };
    },

    async resetPassword(token: string, password: string): Promise<AuthServiceResult> {
      if (!token || password.length < 8) {
        return { ok: false, message: "Проверьте токен и пароль. Пароль должен содержать минимум 8 символов." };
      }

      const tokenHash = hashToken(token);
      const record = await db.passwordResetToken.findUnique({
        where: { tokenHash },
      });

      if (!record || record.expires < new Date()) {
        return { ok: false, message: "Токен сброса пароля недействителен или просрочен." };
      }

      const passwordHash = await bcrypt.hash(password, 12);
      const consumed = await db.$transaction(async (tx) => {
        const claimed = await tx.passwordResetToken.deleteMany({
          where: {
            tokenHash,
            userId: record.userId,
            expires: { gt: new Date() },
          },
        });
        if (claimed.count !== 1) {
          return false;
        }

        await tx.user.update({
          where: { id: record.userId },
          data: {
            passwordHash,
            sessionVersion: { increment: 1 },
          },
        });
        await tx.passwordResetToken.deleteMany({
          where: { userId: record.userId },
        });
        return true;
      });

      if (!consumed) {
        return { ok: false, message: "Токен сброса пароля недействителен или просрочен." };
      }

      await writeAudit("RESET_PASSWORD", record.userId, record.userId);

      return { ok: true, message: "Пароль обновлён. Войдите с новым паролем." };
    },

    async authenticate(email: string, password: string, totp?: string) {
      const normalizedEmail = email.trim().toLowerCase();
      const user = await db.user.findUnique({
        where: { email: normalizedEmail },
        include: { memberships: true },
      });

      if (!user) {
        return { ok: false as const, message: "Неверный email или пароль." };
      }

      const matches = await bcrypt.compare(password, user.passwordHash);
      if (!matches) {
        return { ok: false as const, message: "Неверный email или пароль." };
      }

      if (!user.emailVerified) {
        return {
          ok: false as const,
          message: isDevMailboxEnabled()
            ? "Сначала подтвердите email через локальный почтовый стенд."
            : "Сначала подтвердите email.",
        };
      }

      if (user.totpEnabledAt && user.totpSecretEncrypted) {
        if (!totp?.trim()) {
          return {
            ok: false as const,
            totpRequired: true as const,
            message: "Введите код из приложения-аутентификатора.",
            userId: user.id,
          };
        }
        const { createTotpService } = await import("@/modules/auth/totp-service");
        const totpOk = await createTotpService(db).verifyLoginCode(user.id, totp);
        if (!totpOk) {
          return { ok: false as const, message: "Неверный код двухфакторной защиты." };
        }
      }

      return {
        ok: true as const,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          sessionVersion: user.sessionVersion,
        },
      };
    },
  };
}
