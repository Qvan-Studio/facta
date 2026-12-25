import { describe, expect, it } from "vitest";
import { TransportError } from "../../../src/core/ports/index.ts";
import { hlcAt, remember } from "../../support/ops.ts";
import { START } from "./replica.ts";
import { handMade, MARKER, offline, OP, useWorld, write } from "./world.ts";

/* Every event the sync service logs, each provoked with memory text in the op it is about. */

describe("what sync logs", () => {
  const world = useWorld();

  it("names every event without the text or the scope of a memory", async () => {
    const { a, b } = await world.pair();

    // held: the headers are on the relay, the bodies are not yet.
    await write(a, `held ${MARKER}`);
    world.relay().failNext("putBody", offline());
    await expect(a.sync.push()).rejects.toThrow("made up outage");
    await b.sync.pull();
    await a.sync.push();

    // rejected: a sealed memory under a header that claims to add a device.
    const { structure, content } = remember({ text: `rejected ${MARKER}` }, { opId: OP });
    const extra = { trustType: "device-add" as const, subjectKey: a.deviceId, signerKey: a.deviceId };
    await handMade(a, OP, { structure, content }, extra);
    await b.sync.pull();
    a.clock.advance(120_000); // the relay wants a rising hlc after the header above

    // push-conflict: the relay has another header under this opId.
    const conflicting = await write(a, `conflicting ${MARKER}`);
    const other = remember({ text: `conflicting ${MARKER}` }, { opId: conflicting });
    await handMade(a, conflicting, { structure: other.structure, content: other.content }, { hlc: hlcAt(START + 90_000) });
    await a.sync.push();

    // upload-gone: the content was deleted before it was uploaded.
    await write(a, `gone ${MARKER}`);
    world.relay().failNext("putBody", new TransportError("gone", "made up deletion"));
    await a.sync.push();

    // push-skipped: a device that is in no group.
    const alone = await world.replica();
    await write(alone, `alone ${MARKER}`);
    await alone.sync.push();

    const logs = world.replicas().flatMap((each) => each.logs);
    expect(new Set(logs.map((entry) => entry.event))).toEqual(
      new Set(["held", "rejected", "push-conflict", "upload-gone", "push-skipped"]),
    );
    expect(JSON.stringify(logs)).not.toMatch(/zebra|acme/);
  });
});
