import { describe, expect, it, vi } from "vitest";
import { createMemoryExtractionQueue } from "../../../src/adapters/memory/extraction-queue.ts";
import { createQueueHandoff } from "../../../src/daemon/extraction/queue-handoff.ts";
import type { TranscriptJob } from "../../../src/daemon/extraction-handoff.ts";

const T0 = 1_700_000_000_000;
const job = (event: TranscriptJob["event"]): TranscriptJob => ({
  sessionId: "session-1",
  transcriptPath: "/work/transcripts/session-1.jsonl", // does not exist: the handoff must not read it
  repoScope: "repo:acme/widgets",
  repoRoot: "/work/widgets",
  event,
  at: "2026-01-01T00:00:00.000Z",
});

function setup() {
  const queue = createMemoryExtractionQueue();
  const wake = vi.fn();
  const handoff = createQueueHandoff(queue, { wake }, () => T0, () => "0190a000-0000-7000-8000-000000000001");
  return { queue, wake, handoff };
}

describe("createQueueHandoff", () => {
  it("queues a finished session for now and wakes the worker", async () => {
    const { queue, wake, handoff } = setup();
    expect(await handoff.submit(job("session-end"))).toBe("queued");
    expect(wake).toHaveBeenCalledTimes(1);
    expect(await queue.claimNext(T0)).toMatchObject({
      sessionId: "session-1", transcriptPath: "/work/transcripts/session-1.jsonl",
      repoScope: "repo:acme/widgets", repoRoot: "/work/widgets", enqueuedAt: T0,
    });
  });

  it("schedules a stop ten minutes later, without waking", async () => {
    const { queue, wake, handoff } = setup();
    expect(await handoff.submit(job("stop"))).toBe("queued");
    expect(wake).not.toHaveBeenCalled();
    expect(await queue.claimNext(T0 + 600_000 - 1)).toBeNull();
    expect(await queue.claimNext(T0 + 600_000)).not.toBeNull();
  });
});
