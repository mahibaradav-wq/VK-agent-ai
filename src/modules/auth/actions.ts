"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { auth, signIn, signOut } from "@/auth";
import { createAuthService } from "@/modules/auth/auth-service";
import { createTotpService } from "@/modules/auth/totp-service";
import { storeDevMail } from "@/server/mail/dev-mailbox";
import { prisma } from "@/server/db/prisma";
import { publicSiteUrl } from "@/lib/public-url";
import {
  AUTH_RATE_LIMITS,
  consumeDistributedRateLimit,
  registerRateLimit,
  trustedClientAddress,
} from "@/server/security/rate-limit";
import bcrypt from "bcryptjs";

export type AuthFormState = {
  status: "idle" | "invalid" | "success";
  message: string;
  mailboxUrl?: string;
  email?: string;
  totpRequired?: boolean;
  backupCodes?: string[];
  otpauthUrl?: string;
  totpSecret?: string;
};

function readField(formData: FormData, name: string) {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

function service() {
  return createAuthService(prisma, publicSiteUrl());
}

const rateLimited: AuthFormState = {
  status: "invalid",
  message: "Слишком много попыток. Подождите несколько минут.",
};

async function clientKey(kind: string, extra = "") {
  const requestHeaders = await headers();
  const ip = trustedClientAddress(requestHeaders.get("x-real-ip"));
  return extra ? `${kind}:${ip}:${extra}` : `${kind}:${ip}`;
}

export async function registerUser(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const registerLimit = registerRateLimit();
  const gate = await consumeDistributedRateLimit(await clientKey("register"), registerLimit.limit, registerLimit.windowMs);
  if (!gate.ok) {
    return rateLimited;
  }
  const result = await service().register(readField(formData, "email"), readField(formData, "password"));
  return {
    status: result.ok ? "success" : "invalid",
    message: result.message,
    mailboxUrl: result.ok ? result.mailboxUrl : undefined,
  };
}

export async function loginUser(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const email = readField(formData, "email");
  const password = readField(formData, "password");
  const totp = readField(formData, "totp");
  const gate = await consumeDistributedRateLimit(
    await clientKey("login", email.toLowerCase()),
    AUTH_RATE_LIMITS.login.limit,
    AUTH_RATE_LIMITS.login.windowMs,
  );
  if (!gate.ok) {
    return rateLimited;
  }
  if (totp) {
    const totpGate = await consumeDistributedRateLimit(
      await clientKey("totp", email.toLowerCase()),
      AUTH_RATE_LIMITS.totp.limit,
      AUTH_RATE_LIMITS.totp.windowMs,
    );
    if (!totpGate.ok) {
      return rateLimited;
    }
  }
  const result = await service().authenticate(email, password, totp);

  if (!result.ok) {
    return {
      status: "invalid",
      message: result.message,
      email,
      totpRequired: "totpRequired" in result ? result.totpRequired : false,
    };
  }

  await signIn("credentials", {
    email,
    password,
    totp,
    redirectTo: "/app",
  });

  return { status: "success", message: "Вход выполнен." };
}

export async function logoutUser() {
  const session = await auth();
  if (session?.user?.id) {
    await prisma.user
      .update({
        where: { id: session.user.id },
        data: { sessionVersion: { increment: 1 } },
      })
      .catch(() => undefined);
  }
  await signOut({ redirectTo: "/" });
}

export async function requestPasswordReset(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const email = readField(formData, "email");
  const gate = await consumeDistributedRateLimit(
    await clientKey("reset", email.toLowerCase()),
    AUTH_RATE_LIMITS.reset.limit,
    AUTH_RATE_LIMITS.reset.windowMs,
  );
  if (!gate.ok) {
    return rateLimited;
  }
  const result = await service().requestPasswordReset(email);
  return {
    status: result.ok ? "success" : "invalid",
    message: result.message,
    mailboxUrl: result.ok ? result.mailboxUrl : undefined,
  };
}

export async function resetPassword(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const gate = await consumeDistributedRateLimit(
    await clientKey("reset-password"),
    AUTH_RATE_LIMITS.reset.limit,
    AUTH_RATE_LIMITS.reset.windowMs,
  );
  if (!gate.ok) {
    return rateLimited;
  }

  const result = await service().resetPassword(readField(formData, "token"), readField(formData, "password"));
  if (result.ok) {
    await signOut({ redirect: false });
  }
  return {
    status: result.ok ? "success" : "invalid",
    message: result.message,
  };
}

export async function verifyEmailToken(token: string): Promise<AuthFormState> {
  const result = await service().verifyEmail(token);
  return {
    status: result.ok ? "success" : "invalid",
    message: result.message,
    email: result.email,
  };
}

export async function inspectEmailToken(token: string) {
  return service().inspectEmailToken(token);
}

export async function confirmMailboxEmail(formData: FormData) {
  const token = readField(formData, "token");
  const result = await service().verifyEmail(token);
  if (result.ok && result.email) {
    redirect(`/verify-email?confirmed=1&email=${encodeURIComponent(result.email)}`);
  }
  const email = result.email ? `&email=${encodeURIComponent(result.email)}` : "";
  redirect(`/verify-email?error=1${email}`);
}

export async function resendVerification(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const email = readField(formData, "email");
  const gate = await consumeDistributedRateLimit(
    await clientKey("resend", email.toLowerCase()),
    AUTH_RATE_LIMITS.reset.limit,
    AUTH_RATE_LIMITS.reset.windowMs,
  );
  if (!gate.ok) {
    return rateLimited;
  }
  const result = await service().resendVerification(email);
  return {
    status: result.ok ? "success" : "invalid",
    message: result.message,
    mailboxUrl: result.ok ? result.mailboxUrl : undefined,
    email: result.email,
  };
}

export async function requestContact(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const email = readField(formData, "email");
  const message = readField(formData, "message");
  const gate = await consumeDistributedRateLimit(
    await clientKey("contact"),
    AUTH_RATE_LIMITS.contact.limit,
    AUTH_RATE_LIMITS.contact.windowMs,
  );
  if (!gate.ok) {
    return rateLimited;
  }

  if (!email || message.length < 10) {
    return { status: "invalid", message: "Укажите email и сообщение не короче 10 символов." };
  }

  await storeDevMail({
    to: "team@localhost",
    subject: `Сообщение от ${email}`,
    body: message,
    kind: "contact",
  });

  return {
    status: "success",
    message: "Письмо не отправлялось во внешнюю почту. Сообщение сохранено в локальном почтовом стенде.",
    mailboxUrl: process.env.AUTH_DEV_MAILBOX === "true" ? "/dev/mailbox" : undefined,
  };
}

export async function beginTotpSetup(_prev: AuthFormState, _formData: FormData): Promise<AuthFormState> {
  const session = await auth();
  if (!session?.user?.id || !session.user.email) {
    return { status: "invalid", message: "Нужна действующая сессия." };
  }
  const setup = await createTotpService(prisma).beginSetup(session.user.id, session.user.email);
  return {
    status: "success",
    message: "Добавьте секрет в приложение-аутентификатор и подтвердите кодом.",
    otpauthUrl: setup.otpauthUrl,
    totpSecret: setup.secret,
  };
}

export async function confirmTotpSetup(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const session = await auth();
  if (!session?.user?.id) {
    return { status: "invalid", message: "Нужна действующая сессия." };
  }
  const result = await createTotpService(prisma).confirmSetup(session.user.id, readField(formData, "totp"));
  if (!result.ok) {
    return { status: "invalid", message: result.message };
  }
  await signOut({ redirect: false });
  return {
    status: "success",
    message: `${result.message} Войдите снова с кодом TOTP. Сохраните резервные коды.`,
    backupCodes: result.backupCodes,
  };
}

export async function disableTotp(_prev: AuthFormState, formData: FormData): Promise<AuthFormState> {
  const session = await auth();
  if (!session?.user?.id) {
    return { status: "invalid", message: "Нужна действующая сессия." };
  }
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { passwordHash: true },
  });
  const passwordOk = user ? await bcrypt.compare(readField(formData, "password"), user.passwordHash) : false;
  const result = await createTotpService(prisma).disable(session.user.id, passwordOk, readField(formData, "totp"));
  if (!result.ok) {
    return { status: "invalid", message: result.message };
  }
  await signOut({ redirectTo: "/login" });
  return { status: "success", message: result.message };
}
