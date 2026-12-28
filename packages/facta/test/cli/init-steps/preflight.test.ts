import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unsupportedPlatformMessage } from "../../../src/cli/init-steps/preflight.ts";
import { step, useWorlds } from "./context.ts";
import { factaPkg, writeTree } from "../install/fake-tree.ts";
import { FOREIGN } from "../install/foreign-homes.ts";

describe("unsupportedPlatformMessage", () => {
  it.each([
    ["darwin", "arm64"],
    ["linux", "x64"],
    ["linux", "arm64"],
    ["win32", "x64"],
  ] as const)("accepts %s/%s", (platform, arch) => {
    expect(unsupportedPlatformMessage(platform, arch)).toBeNull();
  });

  it("tells an Intel Mac that the Node build may be the reason", () => {
    expect(unsupportedPlatformMessage("darwin", "x64")).toBe(
      "Facta does not support Intel Macs: its embedding runtime has no build for them. If this Mac has Apple silicon, " +
        "you are running the Intel build of Node; install the arm64 build and try again.",
    );
  });

  it.each([
    ["win32", "arm64"],
    ["freebsd", "x64"],
    ["linux", "arm"],
  ] as const)("refuses %s/%s", (platform, arch) => {
    expect(unsupportedPlatformMessage(platform, arch)).toBe(
      `Facta does not support ${platform}/${arch}. Supported: macOS on Apple silicon, Linux x64 and arm64, Windows x64.`,
    );
  });
});

describe("the preflight step", () => {
  const makeWorld = useWorlds();

  it("is present on a supported machine running the installed package", async () => {
    const { ctx } = await makeWorld();
    expect(await step("preflight").plan(ctx)).toMatchObject({ state: "present" });
  });

  it.each([
    ["24.11.9", /needs Node 24\.12\.0 or newer; this is 24\.11\.9/],
    ["22.20.0", /needs Node 24\.12\.0/],
  ])("refuses Node %s", async (nodeVersion, message) => {
    const { ctx } = await makeWorld();
    await expect(step("preflight").plan({ ...ctx, nodeVersion })).rejects.toThrow(message);
  });

  it("refuses an unsupported platform", async () => {
    const { ctx } = await makeWorld();
    await expect(step("preflight").plan({ ...ctx, platform: "darwin", arch: "x64" })).rejects.toThrow(/Intel Macs/);
  });

  it("refuses a source checkout", async () => {
    const { ctx, root } = await makeWorld();
    await writeTree(join(root, "checkout"), factaPkg({}, "packages/facta"));
    const entryPath = join(root, "checkout", "packages", "facta", "bin", "facta.js");
    await expect(step("preflight").plan({ ...ctx, entryPath })).rejects.toThrow(/must run from the published package/);
  });

  it.each(FOREIGN)("refuses a home where current is %s", async (_name, arrange) => {
    const { ctx } = await makeWorld();
    const message = await arrange(ctx.paths.home);
    // Exact, so another program's 3.12.1 is not called a newer Facta.
    await expect(step("preflight").plan(ctx)).rejects.toThrow(new Error(message));
    expect(message).not.toContain("newer than this package");
  });
});
