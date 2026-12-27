import { databaseReady, localStorageReady } from "@/server/ops/health";

/**
 * Legacy readiness alias used by older runbooks.
 * Liveness is /api/live. Full readiness (worker, Redis, queue) is /api/ready.
 * External integrations are reported separately at /api/integrations.
 */
export async function GET() {
  const db = (await databaseReady()) ? "up" : "down";
  const storage = (await localStorageReady()) ? "up" : "down";
  const ok = db === "up" && storage === "up";
  return Response.json({ ok, db, storage }, { status: ok ? 200 : 503 });
}
