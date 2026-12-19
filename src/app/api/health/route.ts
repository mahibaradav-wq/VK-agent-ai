import { constants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";

import { prisma } from "@/server/db/prisma";

async function localStorageReady() {
  if ((process.env.STORAGE_DRIVER ?? "local") === "s3") {
    return Boolean(
      process.env.S3_BUCKET?.trim() && process.env.S3_ACCESS_KEY?.trim() && process.env.S3_SECRET_KEY?.trim(),
    );
  }
  const dir = process.env.LOCAL_STORAGE_DIR ?? path.join(process.cwd(), "data/media");
  try {
    await access(dir, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export async function GET() {
  let db: "up" | "down" = "down";
  try {
    await prisma.$queryRaw`SELECT 1`;
    db = "up";
  } catch {
    db = "down";
  }

  const storage = (await localStorageReady()) ? "up" : "down";
  const ok = db === "up" && storage === "up";
  return Response.json({ ok, db, storage }, { status: ok ? 200 : 503 });
}
