import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createAuthService } from "@/modules/auth/auth-service";
import { enqueueOrphanObjectCleanup } from "@/modules/media/media-cleanup";
import { prisma } from "@/server/db/prisma";

const auth = createAuthService(prisma, "http://localhost:3000");

async function registerOwner(label: string) {
  const address = `cleanup-conc.${label}.${Date.now()}.${Math.random().toString(16).slice(2)}@example.test`;
  expect((await auth.register(address, "password123")).ok).toBe(true);
  const user = await prisma.user.findUniqueOrThrow({ where: { email: address }, include: { memberships: true } });
  return { userId: user.id, workspaceId: user.memberships[0]!.workspaceId };
}

describe("media cleanup concurrency (PostgreSQL)", () => {
  beforeAll(async () => {
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("enqueueOrphanObjectCleanup creates at most one active job per storageKey under concurrency", async () => {
    const owner = await registerOwner("orphan-enqueue");
    const storageKey = `${owner.workspaceId}/concurrent-orphan`;
    const input = { workspaceId: owner.workspaceId, storageKey, storageDriver: "local" };

    const jobs = await Promise.all([
      enqueueOrphanObjectCleanup(prisma, input),
      enqueueOrphanObjectCleanup(prisma, input),
      enqueueOrphanObjectCleanup(prisma, input),
    ]);
    const uniqueIds = new Set(jobs.map((job) => job.id));
    expect(uniqueIds.size).toBe(1);

    const active = await prisma.mediaCleanupJob.findMany({
      where: {
        workspaceId: owner.workspaceId,
        storageKey,
        status: { in: ["pending", "processing"] },
      },
    });
    expect(active).toHaveLength(1);
  });
});