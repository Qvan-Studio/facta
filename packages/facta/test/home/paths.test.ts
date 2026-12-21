import { createHash } from "node:crypto";
import { userInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { factaPaths, sanitizePipeUser } from "../../src/home/paths.ts";

const safeUser = userInfo().username.replace(/[^A-Za-z0-9._-]/g, "_");

describe("factaPaths on POSIX", () => {
  it("uses FACTA_HOME when set", () => {
    const paths = factaPaths({ FACTA_HOME: "/tmp/f-abc" }, "linux");
    expect(paths).toEqual({
      home: "/tmp/f-abc",
      db: "/tmp/f-abc/facta.db",
      token: "/tmp/f-abc/token",
      socket: "/tmp/f-abc/daemon.sock",
      lock: "/tmp/f-abc/daemon.lock",
      daemonInfo: "/tmp/f-abc/daemon.json",
      config: "/tmp/f-abc/config.json",
      keysDir: "/tmp/f-abc/keys",
      deviceKeys: "/tmp/f-abc/keys/device.json",
      logsDir: "/tmp/f-abc/logs",
      daemonLog: "/tmp/f-abc/logs/daemon.log",
      modelsDir: "/tmp/f-abc/models",
    });
  });

  it("falls back to ~/.facta", () => {
    expect(factaPaths({ HOME: "/home/dev" }, "darwin").home).toBe("/home/dev/.facta");
    expect(factaPaths({ HOME: "/home/dev", FACTA_HOME: "" }, "linux").home).toBe("/home/dev/.facta");
  });

  it("accepts a socket path of exactly 103 bytes and rejects 104", () => {
    const base = "/tmp/";
    const suffix = "/daemon.sock";
    const fits = base + "h".repeat(103 - base.length - suffix.length);
    expect(factaPaths({ FACTA_HOME: fits }, "linux").socket).toHaveLength(103);
    expect(() => factaPaths({ FACTA_HOME: `${fits}h` }, "linux")).toThrow(
      "FACTA_HOME is too long for a Unix socket path (104 bytes, max 103)",
    );
  });

  it("counts bytes, not characters, for the socket limit", () => {
    const home = `/tmp/${"\u00e9".repeat(45)}`; // 90 bytes + "/daemon.sock" (12) + 5 > 103
    expect(() => factaPaths({ FACTA_HOME: home }, "linux")).toThrow(/bytes, max 103/);
  });
});

describe("factaPaths on Windows", () => {
  it("names the pipe after the user, with no suffix for the default home", () => {
    const paths = factaPaths({ USERPROFILE: "C:\\Users\\dev" }, "win32");
    expect(paths.home).toBe("C:\\Users\\dev\\.facta");
    expect(paths.socket).toBe(`\\\\.\\pipe\\facta-${safeUser}`);
    expect(paths.deviceKeys).toBe("C:\\Users\\dev\\.facta\\keys\\device.json");
  });

  it("appends 12 hex characters of the home's SHA-256 when FACTA_HOME is set", () => {
    const home = "C:\\Temp\\f-1";
    const hash = createHash("sha256").update(home).digest("hex").slice(0, 12);
    expect(factaPaths({ FACTA_HOME: home }, "win32").socket).toBe(`\\\\.\\pipe\\facta-${safeUser}-${hash}`);
  });

  it("gives different homes different pipes", () => {
    const a = factaPaths({ FACTA_HOME: "C:\\Temp\\f-1" }, "win32").socket;
    const b = factaPaths({ FACTA_HOME: "C:\\Temp\\f-2" }, "win32").socket;
    expect(a).not.toBe(b);
  });

  it("does not apply the Unix socket length limit", () => {
    const home = `C:\\${"h".repeat(200)}`;
    expect(factaPaths({ FACTA_HOME: home }, "win32").socket).toMatch(/^\\\\\.\\pipe\\facta-/);
  });
});

describe("sanitizePipeUser", () => {
  it("replaces every character outside [A-Za-z0-9._-]", () => {
    expect(sanitizePipeUser("Jane Doe\\x\u00e9-1.a_b")).toBe("Jane_Doe_x_-1.a_b");
  });
});
