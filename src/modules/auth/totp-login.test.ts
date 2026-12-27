import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { createTotpService } from "@/modules/auth/totp-service";
import { totpAt } from "@/server/crypto/totp";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://localhost:3000");
const totp = createTotpService(prisma);

describe("totp login", () => {
  beforeAll(async () => {
    process.env.TOKEN_ENCRYPTION_KEY = process.env.TOKEN_ENCRYPTION_KEY || "totp-login-test-encryption-key-32b";
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("still requires the password and then a valid TOTP code", async () => {
    const email = `totp.${Date.now()}@example.test`;
    const password = "password123";
    expect((await auth.register(email, password)).ok).toBe(true);
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    await prisma.user.update({ where: { id: user.id }, data: { emailVerified: new Date() } });

    const setup = await totp.beginSetup(user.id, email);
    const confirmed = await totp.confirmSetup(user.id, totpAt(setup.secret));
    expect(confirmed.ok).toBe(true);

    const passwordOnly = await auth.authenticate(email, password);
    expect(passwordOnly.ok).toBe(false);
    expect("totpRequired" in passwordOnly && passwordOnly.totpRequired).toBe(true);

    const wrongPassword = await auth.authenticate(email, "wrong-password", totpAt(setup.secret));
    expect(wrongPassword.ok).toBe(false);

    const badTotp = await auth.authenticate(email, password, "000000");
    expect(badTotp.ok).toBe(false);

    const ok = await auth.authenticate(email, password, totpAt(setup.secret));
    expect(ok.ok).toBe(true);
  });
});
