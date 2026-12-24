import { describe, expect, it } from "vitest";
import { runSyncCommand, type SyncCommand, type SyncCommandIo } from "../../../src/cli/sync-command.ts";
import { DaemonCallError } from "../../../src/ipc/client.ts";
import type { SyncPreview } from "../../../src/ipc/methods.ts";

const RUN = { pushed: 3, pulled: 12, held: 1, rejected: 0, conflicts: 0 };

interface Options {
  readonly relay?: boolean;
  readonly reply?: SyncPreview | Error;
  readonly running?: boolean;
}

async function invoke(command: SyncCommand, args: readonly string[], { relay = true, reply = RUN, running = true }: Options = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: unknown[][] = [];
  let closed = 0;
  const io: SyncCommandIo = {
    relayConfigured: () => Promise.resolve(relay),
    connect: () =>
      Promise.resolve(
        running
          ? {
              call: (method: string, params: unknown) => {
                calls.push([method, params]);
                return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply);
              },
              close: () => void (closed += 1),
            }
          : null,
      ),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
  const code = await runSyncCommand(command, args, io);
  return { code, out, err, calls, closed };
}

describe("facta push, pull and sync", () => {
  it.each([
    ["push", "sync.push"],
    ["pull", "sync.pull"],
    ["sync", "sync.run"],
  ] as const)("facta %s asks the daemon for %s and prints one line", async (command, method) => {
    const ran = await invoke(command, []);
    expect(ran).toMatchObject({ code: 0, err: [], closed: 1, out: ["pushed 3, pulled 12, held 1, rejected 0"] });
    expect(ran.calls).toEqual([[method, {}]]);
  });

  it("says there is no relay, without asking the daemon", async () => {
    for (const command of ["push", "pull", "sync"] as const) {
      const ran = await invoke(command, [], { relay: false });
      expect(ran).toMatchObject({ code: 1, calls: [], err: [`facta ${command}: no relay configured; run facta init --relay <url>`] });
    }
  });

  it("fails when the daemon is not running, refuses, or reports a conflict", async () => {
    expect(await invoke("sync", [], { running: false })).toMatchObject({ code: 1, out: [] });
    const refused = await invoke("sync", [], { reply: new DaemonCallError(-32004, "the relay could not be reached") });
    expect(refused).toMatchObject({ code: 1, closed: 1, err: ["facta sync: the relay could not be reached"] });
    const conflict = await invoke("push", [], { reply: { ...RUN, conflicts: 1 } });
    expect(conflict.code).toBe(1);
    expect(conflict.err.join()).toContain("1 conflict");
  });

  it("previews a dry run, with control characters from a peer stripped", async () => {
    const preview = [
      { deviceId: "abcdefgh-rest", opType: "remember/v1", scope: "repo:acme/widgets", excerpt: "Use\u001b[2J pnpm\nnow", hlc: "000000000-0000" },
      { deviceId: "abcdefgh-rest", opType: "pin/v1", scope: null, excerpt: null, hlc: "000000000-0001" },
    ];
    const ran = await invoke("pull", ["--dry-run"], { reply: { ...RUN, pulled: 2, held: 0, preview, previewOmitted: 4 } });
    expect(ran.code).toBe(0);
    expect(ran.calls).toEqual([["sync.pull", { dryRun: true }]]);
    const shown = ran.out.join("\n");
    expect(shown).not.toContain("\u001b");
    expect(ran.out[0]).toContain('remember/v1  repo:acme/widgets  "Use [2J pnpm now"  from abcdefgh');
    expect(ran.out[1]).toContain("pin/v1  from abcdefgh");
    expect(ran.out.at(-2)).toBe("and 4 more");
    expect(ran.out.at(-1)).toBe("would pull 2, held 0, rejected 0 (nothing was applied)");
  });

  it("asks for a resync with sync --resync, and takes the flag nowhere else", async () => {
    const ran = await invoke("sync", ["--resync"]);
    expect([ran.code, ran.calls]).toEqual([0, [["sync.run", { resync: true }]]]);
    expect((await invoke("push", ["--resync"])).code).toBe(2);
    expect((await invoke("pull", ["--resync"])).code).toBe(2);
  });

  it("takes --dry-run on pull only", async () => {
    expect((await invoke("push", ["--dry-run"])).code).toBe(2);
    expect((await invoke("sync", ["extra"])).code).toBe(2);
  });
});
