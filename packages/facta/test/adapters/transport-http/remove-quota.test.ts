import { describe, expect, it } from "vitest";
import { removeDevices } from "../../../src/app/device-remove.ts";
import { device, remember, type Device } from "../../app/retention/support.ts";
import { enroll, startGroup, type Connect } from "../../app/sync/replica.ts";
import { httpTransport, useRelays } from "../../support/relay.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

/* Removing a device from a full group, over the real relay: its reserve is what lets this through. */

describe("removing a device in a full group, over the real relay", { timeout: 60_000 }, () => {
  const roomy = useRelays();
  // Every group is over this: only what the relay's reserve covers gets in.
  const full = useRelays(["--max-group-bytes", "1"]);
  const tempDir = useTempDirs();

  const connectTo =
    (url: string): Connect =>
    ({ deviceId, syncGroupId, crypto }) =>
      httpTransport({ baseUrl: url, syncGroupId, deviceId, sign: (message) => crypto.sign(message) });

  it("still revokes, with a long memory waiting that does not fit", async () => {
    const before = await roomy();
    const connect = connectTo(before.url);
    const a: Device = await device(await tempDir(), connect);
    const [b, c] = [await device(await tempDir(), connect), await device(await tempDir(), connect)];
    await startGroup(a);
    await a.sync.registerGroup();
    await enroll(a, b);
    await enroll(a, c);
    await b.sync.syncOnce();
    // The same relay data, now with no room left.
    const after = await full(undefined, { dataDir: before.dataDir });
    const over = (of: Device) =>
      connectTo(after.url)({ deviceId: of.deviceId, syncGroupId: of.syncGroupId(), crypto: of.crypto });
    // Written after the last trust op, so there is room to stamp the removal ahead of it.
    a.clock.advance(1_000);
    await remember(a, "x".repeat(4000));
    await expect(a.restart(over(a)).syncOnce()).rejects.toMatchObject({ kind: "over-quota" });

    const deps = {
      store: a.store,
      crypto: a.crypto,
      clock: a.clock,
      deviceId: a.deviceId,
      syncGroupId: a.syncGroupId(),
      log: () => undefined,
      sync: a.restart(over(a)),
    };
    // The memory behind the removal is still refused, which is what `notSent` reports.
    expect((await removeDevices(deps, [c.deviceId])).notSent).toContain("over-quota");

    await expect(over(c).pullHeaders({}, 10)).rejects.toMatchObject({ kind: "unauthorized" });
    await b.restart(over(b)).pull();
    const removes = (await b.store.ops.groupOps()).filter((op) => op.structure.type === "device-remove/v1");
    expect(removes).toHaveLength(1);
    expect(b.crypto.currentEpochId()).toBe(a.crypto.currentEpochId());
  });
});
