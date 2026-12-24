import { describe, expect, it } from "vitest";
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
    const ctx = { ...world.ctx, installService: false, service: null };
    expect(await runStep("service", ctx)).toMatchObject({ state: "skipped", detail: "not installed; the daemon starts on demand" });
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
