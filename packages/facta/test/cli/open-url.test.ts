import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { openUrl, type Spawn } from "../../src/cli/open-url.ts";

const URL = "http://127.0.0.1:4711/viewer#code=abc";

function fakeSpawn(event: "spawn" | "error") {
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
  const spawn: Spawn = (command, args, options) => {
    calls.push({ command, args, options: options as Record<string, unknown> });
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    queueMicrotask(() => child.emit(event, new Error("ENOENT")));
    return child;
  };
  return { calls, spawn };
}

describe("openUrl", () => {
  it.each([
    ["darwin", "open", [URL]],
    ["linux", "xdg-open", [URL]],
    ["win32", "C:\\Windows\\System32\\rundll32.exe", ["url.dll,FileProtocolHandler", URL]],
  ] as const)("uses the platform opener on %s, without a shell", async (platform, command, args) => {
    const { calls, spawn } = fakeSpawn("spawn");
    expect(await openUrl(URL, { platform, spawn, env: { SystemRoot: "C:\\Windows" } })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command, args });
    expect(calls[0]?.options.shell).toBeFalsy();
  });

  it("answers false when the opener cannot start", async () => {
    const { spawn } = fakeSpawn("error");
    expect(await openUrl(URL, { platform: "linux", spawn, env: {} })).toBe(false);
  });

  it("answers false when spawn throws", async () => {
    const spawn: Spawn = () => {
      throw new Error("no");
    };
    expect(await openUrl(URL, { platform: "linux", spawn, env: {} })).toBe(false);
  });
});
