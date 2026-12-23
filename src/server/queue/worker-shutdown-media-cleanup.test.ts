import { afterEach, describe, expect, it, vi } from "vitest";

const cleanupCalls = vi.hoisted(() => ({ count: 0 }));

function mockWorkerDeps(options: { cleanup: () => Promise<unknown> }) {
  vi.doMock("@/modules/media/media-cleanup", () => ({
    processPendingMediaCleanupJobs: () => {
      cleanupCalls.count += 1;
      return options.cleanup();
    },
  }));
  vi.doMock("@/modules/ai/paid-settlement", () => ({
    recoverPendingOverageSettlements: async () => ({ failed: 0 }),
    sanitizeDiagnosticError: (error: unknown) => String(error),
  }));
  vi.doMock("@/modules/publishing/publish-service", () => ({
    createPublishService: () => ({
      enqueueDueSchedules: async () => undefined,
      processDueJobs: async () => undefined,
    }),
  }));
}

async function importWorker() {
  return import("@/server/queue/worker");
}

describe("worker shutdown and media cleanup recovery", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/modules/media/media-cleanup");
    vi.doUnmock("@/modules/ai/paid-settlement");
    vi.doUnmock("@/modules/publishing/publish-service");
    cleanupCalls.count = 0;
  });

  it("awaits an in-flight cleanup run before close and supports idempotent shutdown", async () => {
    let releaseCleanup!: () => void;
    const cleanupRunning = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    mockWorkerDeps({
      cleanup: () =>
        cleanupRunning.then(() => ({
          completed: 0,
          cancelled: 0,
          pending: 0,
          skipped: 0,
          errors: [],
        })),
    });
    const worker = await importWorker();
    const events: string[] = [];
    const loop = worker.createWorkerLoop({
      runTick: () => worker.runWorkerTick("shutdown-test"),
      onShutdownBegin: () => {
        worker.markMediaCleanupStopping();
        events.push("stop");
      },
      drainBackground: () => worker.awaitMediaCleanupRecovery(),
      close: async () => {
        events.push("close");
      },
    });

    const tick = loop.triggerTick();
    await vi.waitFor(() => expect(cleanupCalls.count).toBe(1));
    const shut1 = loop.shutdown();
    const shut2 = loop.shutdown();
    expect(events).toEqual(["stop"]);

    releaseCleanup();
    await Promise.all([tick, shut1, shut2]);
    expect(events).toEqual(["stop", "close"]);
    expect(cleanupCalls.count).toBe(1);
  });

  it("does not start a new cleanup run after shutdown has begun", async () => {
    mockWorkerDeps({
      cleanup: async () => ({ completed: 0, cancelled: 0, pending: 0, skipped: 0, errors: [] }),
    });
    const worker = await importWorker();
    worker.markMediaCleanupStopping();
    await worker.startMediaCleanupRecovery();
    await worker.startMediaCleanupRecovery();
    expect(cleanupCalls.count).toBe(0);
  });

  it("still drains when the background cleanup run rejects", async () => {
    mockWorkerDeps({
      cleanup: async () => {
        throw new Error("cleanup_exploded");
      },
    });
    const worker = await importWorker();
    void worker.startMediaCleanupRecovery();
    await vi.waitFor(() => expect(cleanupCalls.count).toBe(1));
    await expect(worker.awaitMediaCleanupRecovery()).resolves.toBeUndefined();
  });
});