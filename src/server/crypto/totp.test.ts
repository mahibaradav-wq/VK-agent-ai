import { describe, expect, it } from "vitest";

import { generateTotpSecret, totpAt, verifyTotp } from "@/server/crypto/totp";

describe("totp", () => {
  it("accepts the current code and rejects a wrong code", () => {
    const secret = generateTotpSecret();
    const now = Date.now();
    const code = totpAt(secret, now);
    expect(verifyTotp(secret, code, now)).toBe(true);
    expect(verifyTotp(secret, "000000", now)).toBe(false);
  });
});
