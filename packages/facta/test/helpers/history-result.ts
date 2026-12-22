import type { MemoryService } from "../../src/app/index.ts";

export type FakeHistory = Awaited<ReturnType<MemoryService["history"]>>;

export const HISTORY_ID = "0190a000-0000-7000-8000-000000000001";

/** A `HistoryResult` the client's schema accepts, one version per text. */
export function historyOf(...texts: string[]): FakeHistory {
  const versions = texts.map((text) => ({
    id: HISTORY_ID,
    deviceId: "made-up-device",
    hlc: "made-up-hlc",
    createdAt: 0,
    status: "live",
    trimmedBy: null,
    forgottenBy: null,
    text,
    origin: null,
  }));
  return { versions, events: [] } as unknown as FakeHistory; // the ids are branded in the service types
}
