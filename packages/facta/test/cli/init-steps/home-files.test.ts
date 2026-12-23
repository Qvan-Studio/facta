import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { runStep, snapshot, step, useWorlds } from "./context.ts";

const posix = process.platform !== "win32";

describe.each(["home", "token", "identity", "config", "model"])("the %s step", (name) => {
  const makeWorld = useWorlds();

  it("plans a change, applies it once and is then present", async () => {
    const { ctx, root } = await makeWorld();
    for (const earlier of ["home", "token", "identity", "config", "model"]) {
      if (earlier === name) break;
      await runStep(earlier, ctx);
    }
    expect((await runStep(name, ctx)).state).toBe("change");
    const before = await snapshot(root);
    expect((await step(name).plan(ctx)).state).toBe("present");
    expect(await snapshot(root)).toEqual(before);
  });
});

describe("the home, config and model steps", () => {
  const makeWorld = useWorlds();

  it.runIf(posix)("tighten a home that others could read, and say so", async () => {
    const { ctx } = await makeWorld();
    await mkdir(ctx.paths.home);
    await chmod(ctx.paths.home, 0o755);
    const plan = await runStep("home", ctx);
    expect(plan.notes).toEqual([`${ctx.paths.home} was open to other users (mode 0755); it is now 0700.`]);
    expect((await stat(ctx.paths.home)).mode & 0o777).toBe(0o700);
  });

  it("keeps a config.json the user wrote", async () => {
    const { ctx } = await makeWorld();
    await runStep("home", ctx);
    await writeFile(ctx.paths.config, '{"logLevel":"debug"}');
    expect((await runStep("config", ctx)).state).toBe("present");
    expect(await readFile(ctx.paths.config, "utf8")).toBe('{"logLevel":"debug"}');
  });

  // The claude-code plan reads the config too, so the command test alone would not notice this one missing.
  it("plan fails on an invalid config.json", async () => {
    const { ctx } = await makeWorld();
    await runStep("home", ctx);
    await writeFile(ctx.paths.config, '{"logLevel":"loud"}');
    await expect(step("config").plan(ctx)).rejects.toThrow("config.json is invalid at: logLevel");
  });

  it("clears the progress line when the download fails too", async () => {
    const { ctx, fake } = await makeWorld();
    fake.modelError = new Error("offline");
    const shown: string[] = [];
    await expect(step("model").apply({ ...ctx, progress: (text) => shown.push(text) })).rejects.toThrow("offline");
    expect(shown).toEqual([""]);
  });

  it("reports download progress only when there is a terminal", async () => {
    const { ctx, fake } = await makeWorld();
    const shown: string[] = [];
    await step("model").apply({ ...ctx, progress: (text) => shown.push(text) });
    expect(shown).toEqual(["model.onnx 50% of 0.0 MB", ""]); // the last call clears the line
    fake.modelPresent = false;
    let passed: unknown = "not called";
    await step("model").apply({ ...ctx, model: { ...ctx.model, ensure: async (onProgress) => void (passed = onProgress) } });
    expect(passed).toBeUndefined();
  });
});
