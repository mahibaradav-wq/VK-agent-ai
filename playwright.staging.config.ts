import { defineConfig } from "@playwright/test";

// Staging e2e talks to the already running isolated stack. It must not start a local Next server
// and must not use prisma against the developer database.
export default defineConfig({
  testDir: "./e2e",
  testIgnore: ["**/manual-resend.spec.ts", "**/manual-resend-server-actions.spec.ts"],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  use: {
    baseURL: process.env.STAGING_BASE_URL ?? "http://127.0.0.1:8080",
    channel: process.env.CI ? undefined : "chrome",
  },
});
