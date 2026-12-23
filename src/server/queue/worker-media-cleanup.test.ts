import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ cleanup: 0, enqueue: 0, process: 0 }));

vi.mock("@/modules/media/media-cleanup", () => ({
  processPendingMediaCleanupJobs: () => {
    calls.cleanup += 1;
    return new Promise(() => undefined);
  },
}));
vi.mock("@/modules/ai/paid-settlement", () => ({
  recoverPendingOverageSettlements: async () => ({ failed: 0 }),
  sanitizeDiagnosticError: (error: unknown) => String(error),
}));
vi.mock("@/modules/publishing/publish-service", () => ({
  createPublishService: () => ({
    enqueueDueSchedules: async () => {
      calls.enqueue += 1;
    },
    processDueJobs: async () => {
      calls.process += 1;
    },
  }),
}));

describe("worker tick and media cleanup recovery", () => {
  it("keeps publishing when a cleanup run hangs and never starts a second one", async () => {
    const { runWorkerTick } = await import("@/server/queue/worker");

    await runWorkerTick("test-worker");
    await runWorkerTick("test-worker");

    expect(calls).toEqual({ cleanup: 1, enqueue: 2, process: 2 });
  });
});
