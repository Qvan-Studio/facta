import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { foreignCurrentMessage } from "../../../src/cli/install/foreign-current.ts";
import { installLayout } from "../../../src/cli/install/layout.ts";
import { packageIn } from "../../../src/home/install-paths.ts";
import { useTempDirs } from "../../support/temp-dir.ts";
import { FOREIGN, linkMessage } from "./foreign-homes.ts";

describe("foreignCurrentMessage", () => {
  const makeDir = useTempDirs();

  it.each(FOREIGN)("refuses %s", async (_name, arrange) => {
    const home = await makeDir();
    const message = await arrange(home);
    expect(await foreignCurrentMessage(installLayout(home))).toBe(message);
  });

  it("is null when there is no current", async () => {
    expect(await foreignCurrentMessage(installLayout(await makeDir()))).toBeNull();
  });

  it("is null for a link to a Facta version of this home", async () => {
    const layout = installLayout(await makeDir());
    await mkdir(packageIn(layout.versionDir("0.1.0")), { recursive: true });
    await symlink(layout.versionDir("0.1.0"), layout.current, "junction");
    expect(await foreignCurrentMessage(layout)).toBeNull();
  });

  it("is null for a link to a version of this home that was deleted", async () => {
    const layout = installLayout(await makeDir());
    await mkdir(layout.versionsDir);
    await symlink(layout.versionDir("0.1.0"), layout.current, "junction");
    expect(await foreignCurrentMessage(layout)).toBeNull();
  });

  // A junction's target is always absolute, so only a POSIX link can show this.
  it.skipIf(process.platform === "win32")("shows a relative target resolved", async () => {
    const home = await makeDir();
    await symlink(join("releases", "42"), installLayout(home).current);
    expect(await foreignCurrentMessage(installLayout(home))).toBe(linkMessage(home, join(home, "releases", "42")));
  });
});
