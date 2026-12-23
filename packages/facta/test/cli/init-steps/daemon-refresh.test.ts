import { describe, expect, it } from "vitest";
import { DaemonRefusedError } from "../../../src/cli/init-steps/index.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { runStep, useWorlds } from "./context.ts";

describe("the daemon-refresh step", () => {
  const makeWorld = useWorlds();

  it.each([null, FACTA_VERSION])("leaves the daemon alone when its version is %j", async (running) => {
    const { ctx, fake } = await makeWorld();
    fake.daemonVersion = running;
    expect((await runStep("daemon-refresh", ctx)).state).toBe("present");
    expect(fake.shutdowns).toBe(0);
  });

  it("shuts down a daemon of another version", async () => {
    const { ctx, fake } = await makeWorld();
    fake.daemonVersion = "0.0.9";
    expect((await runStep("daemon-refresh", ctx)).state).toBe("change");
    expect(fake.shutdowns).toBe(1);
  });

  it.each([
    [4242, "Stop the running Facta daemon (pid 4242), then start a new agent session."],
    [null, "Stop the running Facta daemon, then start a new agent session."],
  ])("asks the user to stop a daemon that does not answer (pid %j)", async (pid, manual) => {
    const { ctx, fake } = await makeWorld();
    fake.daemonError = new DaemonRefusedError(pid);
    expect(await runStep("daemon-refresh", ctx)).toMatchObject({ state: "skipped", manual });
    expect(fake.shutdowns).toBe(0);
  });
});
