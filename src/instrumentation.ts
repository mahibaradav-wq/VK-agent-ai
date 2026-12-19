export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const dns = await import("node:dns");
    dns.setDefaultResultOrder("ipv4first");
    const { assertAuthSecret, assertProductionCabinetGuards, assertStagingGuards } = await import(
      "@/server/security/secrets"
    );
    assertAuthSecret();
    if (process.env.POLKA_STAGING === "true") {
      assertStagingGuards();
    } else if (process.env.POLKA_REQUIRE_PROD_SECRETS === "true") {
      assertProductionCabinetGuards();
    }
    if ((process.env.STORAGE_DRIVER ?? "local") !== "s3") {
      const { mkdir } = await import("node:fs/promises");
      const path = await import("node:path");
      const dir = process.env.LOCAL_STORAGE_DIR ?? path.join(process.cwd(), "data/media");
      await mkdir(dir, { recursive: true, mode: 0o700 });
    }
  }
}
