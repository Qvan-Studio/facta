import { describe, expect, it } from "vitest";
import { DaemonRefusedError, StepFailure } from "../../../src/cli/init-steps/index.ts";
import { ServiceError, ServiceRefusedError } from "../../../src/cli/service/index.ts";
import { writeDaemonInfo } from "../../../src/home/daemon-info.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { runStep, step, useWorlds, type FakeWorld } from "./context.ts";

const INSTALL_STEPS = ["home", "version", "launchers", "current"];

describe("the service step", () => {
  const makeWorld = useWorlds();

  async function installed(): Promise<FakeWorld & { readonly ctx: { installService: boolean } }> {
    const world = await makeWorld();
    for (const name of INSTALL_STEPS) await runStep(name, world.ctx);
    return { ...world, ctx: { ...world.ctx, installService: true } };
  }

  it("is skipped with --no-service, without asking the service manager", async () => {
    const world = await installed();
    const ctx = { ...world.ctx, installService: false, noService: true, service: null };
    expect(await runStep("service", ctx)).toMatchObject({ state: "skipped", detail: "not set up by this run" });
    expect(world.fake.service.calls).toEqual([]);
  });

  it("installs the launcher under current, starts it and waits for its version", async () => {
    const world = await installed();
    expect(await runStep("service", world.ctx)).toMatchObject({ state: "change" });
    expect(world.fake.service.calls).toEqual(["install", "restart"]);
    expect(world.fake.service.spec?.program).toContain("current");
    expect(world.fake.service.spec?.env).toEqual({ FACTA_HOME: world.ctx.paths.home });
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
  });

  it("changes nothing when the definition is in place and the daemon runs", async () => {
    const world = await installed();
    await runStep("service", world.ctx);
    world.fake.service.calls.length = 0;
    expect((await runStep("service", world.ctx)).state).toBe("present");
    expect(world.fake.service.calls).toEqual([]);
  });

  it("stops a daemon the service does not run before it starts the service", async () => {
    const world = await installed();
    world.fake.daemonVersion = FACTA_VERSION;
    await runStep("service", world.ctx);
    expect(world.fake.shutdowns).toBe(1);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
  });

  it("starts an unchanged service whose daemon is down", async () => {
    const world = await installed();
    await runStep("service", world.ctx);
    world.fake.daemonVersion = null;
    world.fake.service.calls.length = 0;
    await runStep("service", world.ctx);
    expect(world.fake.service.calls).toEqual(["restart"]);
  });

  it("fails with the log path when the daemon does not come up", async () => {
    const world = await installed();
    world.fake.service.broken = [FACTA_VERSION];
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({
      name: "DaemonStartError",
      message: expect.stringContaining(world.ctx.paths.daemonLog) as string,
    });
  });

  it("fails the same way when the service manager refuses", async () => {
    const world = await installed();
    world.fake.service.installError = new Error("launchctl bootstrap failed: made up");
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({
      name: "DaemonStartError",
      message: expect.stringContaining("made up") as string,
    });
  });

  it("ends as skipped when the account may not have the service, with the old daemon stopped", async () => {
    const world = await installed();
    world.fake.daemonVersion = "0.0.9";
    world.fake.service.installError = new ServiceRefusedError("made-up refusal");
    expect(await step("service").apply(world.ctx)).toEqual({
      state: "skipped",
      detail: "the service cannot be set up on this account: made-up refusal; the daemon will start on demand",
      manual: "Nothing to do: the MCP server starts the daemon when an agent needs it.",
    });
    expect(world.fake.shutdowns).toBe(1);
  });

  it("still reports a daemon that did not stop when the service is refused", async () => {
    const world = await installed();
    world.fake.daemonVersion = "0.0.9";
    world.fake.shutdownError = new Error("made-up stop failure");
    world.fake.service.installError = new ServiceRefusedError("made-up refusal");
    await expect(step("service").apply(world.ctx)).rejects.toThrow("Could not stop the running daemon: made-up stop failure");
  });

  /** What a running daemon leaves in its home: where `stopDaemon` reads the pid. */
  const daemonInfo = (world: FakeWorld): Promise<void> =>
    writeDaemonInfo(world.ctx.paths, {
      pid: 4242,
      httpPort: null,
      protocolVersion: "1.0",
      daemonVersion: "0.0.9",
      socketPath: "/made/up.sock",
      startedAt: "2026-12-15T10:00:00.000Z",
    });

  /** A daemon that refuses this version and will not take a shutdown. */
  function refuse(world: FakeWorld, { owned = false } = {}): void {
    world.fake.daemonVersion = "0.0.9";
    world.fake.daemonError = new DaemonRefusedError(4242);
    world.fake.shutdownError = new Error("made-up refusal. Run `facta upgrade`.");
    world.fake.service.holder = !owned;
  }

  it("says what to stop, and is no start failure, when a daemon that is not the service's refuses", async () => {
    const world = await installed();
    refuse(world);
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({
      name: "StepFailure",
      manual: expect.stringContaining("(pid 4242)") as string,
      message: expect.not.stringContaining("facta upgrade") as string,
    });
  });

  it("says the same when the restart itself fails on the refusal, as on Windows", async () => {
    const world = await installed();
    refuse(world);
    world.fake.service.restartError = new Error("made up");
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({ name: "StepFailure" });
  });

  it("is a start failure when the registration fails, whatever the old daemon does", async () => {
    const world = await installed();
    await daemonInfo(world);
    refuse(world);
    world.fake.service.installError = new Error("made up");
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({
      name: "DaemonStartError",
      manual: expect.stringContaining("(pid 4242)") as string,
    });
  });

  it("asks for no stop when the daemon that refused is gone and the new one does not come up", async () => {
    const world = await installed();
    await daemonInfo(world);
    refuse(world, { owned: true });
    world.fake.service.broken = [FACTA_VERSION];
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({
      name: "DaemonStartError",
      manual: expect.not.stringContaining("Stop the running") as string,
    });
  });

  it("lets the restart replace a refusing daemon that is the service's own", async () => {
    const world = await installed();
    refuse(world, { owned: true });
    await runStep("service", world.ctx);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
  });

  it("keeps the pid to stop when a daemon that would not stop blocks the new one", async () => {
    const world = await installed();
    await daemonInfo(world);
    world.fake.daemonVersion = "0.0.9";
    world.fake.shutdownError = new Error("made up");
    world.fake.service.holder = true;
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({
      name: "DaemonStartError",
      manual: expect.stringMatching(/\(pid 4242\).*log is at/s) as string,
    });
  });

  it("does not stop the service's own daemon before it restarts it", async () => {
    const world = await installed();
    await runStep("service", world.ctx);
    world.fake.service.calls.length = 0;
    const shutdowns = world.fake.shutdowns;
    world.fake.daemonVersion = "0.0.9";
    await runStep("service", world.ctx);
    expect(world.fake.shutdowns).toBe(shutdowns);
    expect(world.fake.service.calls).toEqual(["restart"]);
  });

  it("stops a daemon that outlives the restart of a running service", async () => {
    const world = await installed();
    await runStep("service", world.ctx);
    world.fake.service.calls.length = 0;
    const shutdowns = world.fake.shutdowns;
    Object.assign(world.fake, { daemonVersion: "0.0.9" });
    world.fake.service.holder = true;
    await runStep("service", world.ctx);
    expect(world.fake.shutdowns).toBe(shutdowns + 1);
    expect(world.fake.service.calls).toEqual(["restart", "restart"]);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
  });

  it("leaves the running daemon alone when a changed definition cannot be registered", async () => {
    const world = await installed();
    await runStep("service", world.ctx);
    const shutdowns = world.fake.shutdowns;
    Object.assign(world.fake.service, { spec: null, installError: new Error("made up") });
    world.fake.daemonVersion = "0.0.9";
    await expect(runStep("service", world.ctx)).rejects.toMatchObject({ name: "DaemonStartError" });
    expect(world.fake.shutdowns).toBe(shutdowns);
  });

  describe("with --no-service", () => {
    async function withDefinition(loaded: boolean) {
      const world = await installed();
      Object.assign(world.fake.service, { installed: true, loaded });
      return { world, ctx: { ...world.ctx, installService: false, noService: true } };
    }

    it("removes a definition that is not loaded", async () => {
      const { world, ctx } = await withDefinition(false);
      expect(await runStep("service", ctx)).toMatchObject({ state: "change", detail: expect.stringContaining("remove") as string });
      expect(world.fake.service.calls).toEqual(["uninstall"]);
    });

    // An error that is not a `StepFailure` would end the run, with the agents not set up.
    it("fails only this step when the definition cannot be removed", async () => {
      const { world, ctx } = await withDefinition(false);
      world.fake.service.uninstallError = new ServiceError("made-up refusal");
      const failure = await step("service").apply(ctx).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StepFailure);
      expect(failure).toMatchObject({ message: expect.stringContaining("made-up refusal") as string });
      const file = world.ctx.service!.definitionPath();
      expect((failure as StepFailure).manual).toBe(`To finish, run: made-up remove command\n  Then delete ${file}.`);
    });

    it("leaves a loaded service and says that it is still used", async () => {
      const { world, ctx } = await withDefinition(true);
      expect(await runStep("service", ctx)).toMatchObject({
        state: "skipped",
        detail: expect.stringContaining("stays and is still used") as string,
        manual: expect.not.stringContaining("when an agent needs it") as string,
      });
      expect(world.fake.service.calls).toEqual([]);
    });

    it("keeps the definition when the service manager cannot be reached", async () => {
      const { world, ctx } = await withDefinition(false);
      world.fake.service.unreachable = true;
      expect(await runStep("service", ctx)).toMatchObject({
        state: "skipped",
        detail: expect.stringContaining("cannot be reached from this session") as string,
        manual:
          "Run facta init --no-service again from a normal login session of this user: " +
          "it removes a definition that is not loaded, and leaves a loaded service in place.",
      });
      expect(world.fake.service.calls).toEqual([]);
    });

    it("only asks the daemon to stop when the definition is about to go", async () => {
      const { world, ctx } = await withDefinition(false);
      world.fake.daemonVersion = "0.0.9";
      expect((await step("daemon-refresh").plan(ctx)).detail).toContain("stop the running daemon");
    });
  });

  it.each([
    [{ kind: "unavailable" }, "no user service manager; the daemon will start on demand"],
    [{ kind: "foreign", home: "/made/up/other" }, "the service already runs Facta from /made/up/other; this home starts its daemon on demand"],
    [{ kind: "foreign", home: null }, "the service already runs Facta from another home; this home starts its daemon on demand"],
  ] as const)("warns and goes on for %j", async (blocker, detail) => {
    const world = await installed();
    world.fake.service.blocker = blocker;
    expect(await step("service").plan(world.ctx)).toMatchObject({ state: "skipped", detail });
    expect(world.fake.service.calls).toEqual([]);
  });
});

describe("the daemon-refresh step with a service", () => {
  const makeWorld = useWorlds();

  it("restarts the home's service for a daemon of another version", async () => {
    const world = await makeWorld();
    for (const name of INSTALL_STEPS) await runStep(name, world.ctx);
    world.fake.service.installed = true;
    world.fake.daemonVersion = "0.0.9";
    await runStep("daemon-refresh", world.ctx);
    expect(world.fake.service.calls).toEqual(["restart"]);
    expect(world.fake.shutdowns).toBe(0);
    expect(world.fake.daemonVersion).toBe(FACTA_VERSION);
  });

  it("leaves the restart to the service step, which runs before it", async () => {
    const world = await makeWorld();
    world.fake.daemonVersion = "0.0.9";
    const plan = await step("daemon-refresh").plan({ ...world.ctx, installService: true });
    expect(plan).toMatchObject({ state: "present", detail: "the service step restarts it" });
  });
});
