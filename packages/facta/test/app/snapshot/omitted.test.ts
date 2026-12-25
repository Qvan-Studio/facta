import { describe, expect, it } from "vitest";
import { useWorld, write } from "../sync/world.ts";
import { digest, frontier, joined, latestBlob, produce, resign, serving, syncOver } from "./support.ts";

describe("ops a producer left out", () => {
  const world = useWorld();

  it("arrive with the tail, although they are below the snapshot's frontier", async () => {
    const { a } = await world.pair();
    const omitted = [await write(a, "First made-up note"), await write(a, "Second made-up note")];
    omitted.push(await write(a, "Third made-up note"));
    const last = await write(a, "Fourth made-up note");
    await a.sync.syncOnce();
    const c = await joined(a, () => world.replica());
    await produce(a);
    const blob = resign(a, await latestBlob(a), (parts) => {
      const keep = parts.headers.map((h) => !omitted.includes(h.opId));
      parts.headers = parts.headers.filter((_, i) => keep[i]);
      parts.structures = parts.structures.filter((_, i) => keep[i]);
      parts.heads = parts.heads.filter((ref) => !omitted.includes(ref.opId));
    });
    const newestOmitted = (await a.store.ops.header(omitted[2]!))!.hlc;
    expect(blob.manifest.frontier[a.deviceId]! > newestOmitted).toBe(true);
    expect(blob.headers.map((h) => h.opId)).toContain(last);

    const spy = serving(c.transport, [blob]);
    await syncOver(c, spy.transport).syncOnce();

    const structures = spy.bodies.filter((key) => key.endsWith(":structure")).sort();
    expect(structures).toEqual(omitted.map((id) => `${id}:structure`).sort());
    expect(await digest(c)).toBe(await digest(a));
    expect(await frontier(c)).toEqual(await frontier(a));
  });
});
