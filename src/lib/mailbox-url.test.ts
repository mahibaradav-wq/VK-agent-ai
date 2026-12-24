import { describe, expect, it } from "vitest";

import { isAutomatedMailboxAddress, mailboxActionUrl, mailboxToken } from "@/lib/mailbox-url";

describe("mailboxActionUrl", () => {
  it("keeps a relative confirmation link on the current host", () => {
    expect(mailboxActionUrl("/verify-email?token=abc")).toBe("/verify-email?token=abc");
  });

  it("strips a dead tunnel host so confirmation still opens here", () => {
    expect(mailboxActionUrl("https://old-tunnel.trycloudflare.com/verify-email?token=abc")).toBe(
      "/verify-email?token=abc",
    );
    expect(mailboxActionUrl("http://localhost:3000/reset-password?token=xyz")).toBe("/reset-password?token=xyz");
  });

  it("extracts the token from either form", () => {
    expect(mailboxToken("https://example.test/verify-email?token=secret")).toBe("secret");
    expect(mailboxToken("/reset-password?token=secret")).toBe("secret");
  });

  it("rejects protocol-relative and script URLs instead of leaving the site", () => {
    expect(mailboxActionUrl("//evil.example/phish")).toBe("");
    expect(mailboxActionUrl("/\\evil.example")).toBe("");
    expect(mailboxActionUrl("javascript:alert(1)")).toBe("");
    expect(mailboxActionUrl("https://evil.example//phish")).toBe("");
  });
});

describe("isAutomatedMailboxAddress", () => {
  it("recognizes Playwright and vitest @example.test inboxes", () => {
    expect(isAutomatedMailboxAddress("e2e.cabinet.1792924520616.3af4d604f6be@example.test")).toBe(true);
    expect(isAutomatedMailboxAddress("taken.1@Example.Test")).toBe(true);
    expect(isAutomatedMailboxAddress("you@gmail.com")).toBe(false);
    expect(isAutomatedMailboxAddress("user@example.com")).toBe(false);
    expect(isAutomatedMailboxAddress("")).toBe(false);
    expect(isAutomatedMailboxAddress(null)).toBe(false);
  });
});
