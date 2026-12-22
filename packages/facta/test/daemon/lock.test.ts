import { afterEach, describe, expect, it } from "vitest";
import { LockHeldError } from "../../src/adapters/sqlite/process-lock.ts";
import { startTestDaemon, type TestDaemon } from "../helpers/test-daemon.ts";

describe("daemon lock", () => {
  const daemons: TestDaemon[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  it("rejects a second daemon on the same home with LockHeldError", async () => {
    const first = await startTestDaemon();
    daemons.push(first);
    await expect(startTestDaemon({ home: first.home })).rejects.toBeInstanceOf(LockHeldError);
  });

  it("lets a new daemon start once the first one stopped", async () => {
    const first = await startTestDaemon();
    await first.daemon.stop("test");
    const second = await startTestDaemon({ home: first.home });
    daemons.push(second, first);
    expect(second.home).toBe(first.home);
  });
});
