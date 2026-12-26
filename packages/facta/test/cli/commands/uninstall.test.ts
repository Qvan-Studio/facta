import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runUninstall, syncDeviceOf, type SyncDevice, type UninstallIo } from "../../../src/cli/commands/uninstall.ts";
import { peekKeys } from "../../../src/cli/wire.ts";
import { useWorlds, type FakeWorld } from "../init-steps/context.ts";
import { programsThere, setUp } from "../uninstall-steps/world.ts";

const makeWorld = useWorlds();
const ready = async (): Promise<FakeWorld> => setUp(await makeWorld());

const DEVICE = "AbCdEfGh1234567890made-up-device-id-000000x";
const GROUP: SyncDevice = { kind: "group", deviceId: DEVICE };

interface Run {
  readonly code: number;
  readonly out: string;
  readonly err: string;
  readonly questions: string[];
  /** What had been printed when the question was asked. */
  readonly before: string;
}

interface Options {
  readonly args?: readonly string[];
  readonly isTTY?: boolean;
  /** What the user types; null closes the input. */
  readonly answer?: string | null;
  readonly device?: SyncDevice;
  readonly io?: Partial<UninstallIo>;
}

async function uninstall(world: FakeWorld, options: Options = {}): Promise<Run> {
  const { args = ["--yes"], isTTY = false, answer = null, device = { kind: "none" } } = options;
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  let before = "";
  const code = await runUninstall(args, {
    platform: world.ctx.platform,
    arch: world.ctx.arch,
    isTTY,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    ask: (question) => {
      questions.push(question);
      before = out.join("\n");
      return Promise.resolve(answer);
    },
    createContext: ({ print }) => Promise.resolve({ ...world.ctx, print, syncDevice: () => device }),
    ...options.io,
  });
  return { code, out: out.join("\n"), err: err.join("\n"), questions, before };
}

const asked = (answer: string | null, args: readonly string[] = []): Options => ({ args, isTTY: true, answer });

describe("facta uninstall, before any work", () => {
  it.each([[["--nope"]], [["extra"]]])("exits 2 on %j", async (args) => {
    const world = await ready();
    const createContext = vi.fn();
    expect((await uninstall(world, { args, io: { createContext } })).code).toBe(2);
    expect(createContext).not.toHaveBeenCalled();
  });

  it("needs --yes without a terminal", async () => {
    const world = await ready();
    const createContext = vi.fn();
    const run = await uninstall(world, { args: ["--purge"], io: { createContext } });
    expect(run.code).toBe(2);
    expect(run.err).toContain("run again with --yes to continue non-interactively");
    expect(createContext).not.toHaveBeenCalled();
  });
});

describe("facta uninstall", () => {
  it("shows what it will remove and asks once", async () => {
    const world = await ready();
    const run = await uninstall(world, asked("y"));
    expect(run.code).toBe(0);
    expect(run.questions).toEqual(["Remove these? [y/N] "]);
    expect(run.before).toMatch(/^facta uninstall will:\n→ claude-code /);
    for (const name of ["codex", "service", "programs"]) expect(run.before).toContain(`→ ${name} `);
    expect(programsThere(world)).toBe(false);
  });

  it.each(["n", "", null])("changes nothing on the answer %j", async (answer) => {
    const world = await ready();
    const run = await uninstall(world, asked(answer));
    expect(run.code).toBe(2);
    expect(run.err).toContain("Nothing was changed.");
    expect(programsThere(world)).toBe(true);
    expect(world.fake.service.calls).toEqual([]);
  });

  it("says what stays, where, and how to delete it later", async () => {
    const world = await ready();
    const run = await uninstall(world);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`Kept in ${world.ctx.paths.home}`);
    expect(run.out).toContain("npx --ignore-scripts @qvan-studio/facta uninstall --purge");
    expect(run.out).toContain("npx --ignore-scripts @qvan-studio/facta init");
    expect(run.out).toContain(".facta-backup");
  });

  it("asks nothing when there is nothing to do, and exits 0", async () => {
    const world = await ready();
    await uninstall(world);
    const run = await uninstall(world, asked(null));
    expect(run.code).toBe(0);
    expect(run.questions).toEqual([]);
    expect(run.out).not.toContain("facta uninstall will:");
    expect(run.out).toContain("nothing installed");
  });

  it("exits 1 when a step fails", async () => {
    const world = await ready();
    await writeFile(join(world.userHome, ".codex", "config.toml"), "[[[");
    const run = await uninstall(world);
    expect(run.code).toBe(1);
    expect(programsThere(world)).toBe(false);
  });
});

describe("facta uninstall --purge", () => {
  it.each(["y", "yes", "DELETE", "", null])("deletes nothing on the answer %j", async (answer) => {
    const world = await ready();
    const run = await uninstall(world, asked(answer, ["--purge"]));
    expect(run.code).toBe(2);
    expect(run.err).toContain("Nothing was changed.");
    expect(programsThere(world)).toBe(true);
    expect(existsSync(world.ctx.paths.deviceKeys)).toBe(true);
  });

  it("takes the typed word delete", async () => {
    const world = await ready();
    const run = await uninstall(world, asked("  delete ", ["--purge"]));
    expect(run.code).toBe(0);
    expect(run.questions).toHaveLength(1);
    expect(run.questions[0]).toContain('"delete"');
    expect(existsSync(world.ctx.paths.home)).toBe(false);
  });

  it("needs no question with --yes, and keeps a stranger's file", async () => {
    const world = await ready();
    const stranger = join(world.ctx.paths.home, "notes.txt");
    await writeFile(stranger, "keep me");
    const run = await uninstall(world, { args: ["--purge", "--yes"] });
    expect(run.code).toBe(0);
    expect(run.questions).toEqual([]);
    expect(await readFile(stranger, "utf8")).toBe("keep me");
    expect(run.out).toContain("relay");
    expect(run.out).not.toContain("Kept in ");
  });

  it("warns a device of a sync group before the question, and with --yes too", async () => {
    for (const options of [asked("delete", ["--purge"]), { args: ["--purge", "--yes"] }]) {
      const world = await ready();
      const run = await uninstall(world, { ...options, device: GROUP });
      const warned = run.questions.length === 0 ? run.out : run.before;
      expect(warned).toContain("still trust this one");
      expect(warned).toContain("facta device remove AbCdEfGh");
      expect(warned).toContain("recovery phrase");
      expect(warned).toContain("relay");
    }
  });

  it("writes an id that starts with a dash so that the command takes it", async () => {
    const world = await ready();
    const run = await uninstall(world, { args: ["--purge", "--yes"], device: { kind: "group", deviceId: `-${DEVICE}` } });
    expect(run.out).toContain("facta device remove -- -AbCdEfG");
  });

  it("warns that a key file it cannot read may be in a group", async () => {
    const world = await ready();
    const run = await uninstall(world, { args: ["--purge", "--yes"], device: { kind: "unknown" } });
    expect(run.out).toContain("may be in a sync group");
  });

  it("does not speak of a group for a device that has none", async () => {
    const world = await ready();
    const run = await uninstall(world, { args: ["--purge", "--yes"] });
    expect(run.out).not.toContain("sync group");
    expect(run.out).toContain("cannot be undone");
  });

  it("without --purge warns of nothing", async () => {
    const world = await ready();
    expect((await uninstall(world, { device: GROUP })).out).not.toContain("cannot be undone");
  });
});

describe("syncDeviceOf", () => {
  const of = (home: string): SyncDevice => syncDeviceOf(() => peekKeys(home));

  it("says none without a key file and for a key that joined no group", async () => {
    const world = await makeWorld();
    expect(of(world.ctx.paths.home)).toEqual({ kind: "none" });
    await setUp(world);
    expect(of(world.ctx.paths.home)).toEqual({ kind: "none" });
  });

  it("names the device of a group, and says unknown for a file it cannot read", async () => {
    const world = await makeWorld();
    const { home, deviceKeys } = world.ctx.paths;
    await mkdir(dirname(deviceKeys), { recursive: true });
    await writeFile(deviceKeys, "{ not json", { mode: 0o600 });
    expect(of(home)).toEqual({ kind: "unknown" });
    const state = { deviceId: DEVICE, recovery: {} };
    expect(syncDeviceOf(() => ({ state }) as never)).toEqual(GROUP);
  });
});
