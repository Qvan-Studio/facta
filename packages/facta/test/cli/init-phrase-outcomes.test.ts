import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createSqliteStore } from "../../src/adapters/sqlite/index.ts";
import type { SyncSetup } from "../../src/cli/init-steps/contract.ts";
import { PromptClosedError, type Prompt } from "../../src/cli/prompts/recovery-phrase.ts";
import { createSyncSetup } from "../../src/cli/wire.ts";
import { useWorlds, type FakeWorld } from "./init-steps/context.ts";
import { fakeUser, init, keys, storedTypes, type FakeUser } from "./init-steps/phrase-user.ts";

/*
 * After the phrase is confirmed, whether the words on the user's paper count depends on the key
 * file write. Each way it can go has to clear the screen and say which it was.
 */

const CLEAR = "\u001b[2J\u001b[3J\u001b[H";
const INTERRUPTED =
  'If this is interrupted, run "facta init" again: a new phrase there means the one you wrote down does not count.';
const CREATED = "Sync keys created. Keep the recovery phrase you wrote down.";
const COUNTS = 'The sync keys were created, so the recovery phrase you wrote down counts: keep it. Run "facta init" again to finish.';
const DOES_NOT_COUNT =
  'The recovery phrase you wrote down does not count: no sync keys were stored for it. Discard it and run "facta init" again.';
const UNKNOWN =
  "Facta could not read the key file to see whether the sync keys were created. " +
  'Keep the recovery phrase you wrote down unless "facta init" shows you a new one.';
const UNCONFIRMED = "Any words shown do not count.";

/** What is on the screen since it was last cleared. Fails when it never was. */
function sinceCleared(user: FakeUser): string {
  const parts = user.screen().split(CLEAR);
  expect(parts).toHaveLength(2);
  expect(parts[1]).not.toMatch(/\d+\. [a-z]+/);
  return parts[1] as string;
}

async function failStoreWrites(world: FakeWorld): Promise<() => void> {
  await mkdir(dirname(world.ctx.paths.db), { recursive: true });
  await (await createSqliteStore({ path: world.ctx.paths.db })).close();
  const run = (sql: string): void => {
    const db = new DatabaseSync(world.ctx.paths.db);
    db.exec(sql);
    db.close();
  };
  run("CREATE TRIGGER made_up_full BEFORE INSERT ON ops BEGIN SELECT RAISE(ABORT, 'made-up disk full'); END");
  return () => run("DROP TRIGGER made_up_full");
}

describe("facta init after the recovery phrase is confirmed", () => {
  const makeWorld = useWorlds();

  it("has already cleared the screen when the keys start to be stored", async () => {
    const world = await makeWorld();
    const user = fakeUser();
    let atCommit = "";
    const sync: SyncSetup = {
      ...world.ctx.sync,
      draft: (use) =>
        world.ctx.sync.draft((draft) =>
          // A Ctrl-C during the write leaves exactly this on the terminal.
          use({ ...draft, commit: () => ((atCommit = user.screen()), draft.commit()) }),
        ),
    };
    await init({ ...world, ctx: { ...world.ctx, sync } }, user.prompt);
    expect(atCommit.split(CLEAR)[1]).toContain(INTERRUPTED);
  });

  it("says to keep the phrase when the keys are stored", async () => {
    const world = await makeWorld();
    const user = fakeUser();
    expect((await init(world, user.prompt)).code).toBe(0);
    expect(sinceCleared(user)).toContain(CREATED);
  });

  it("says the phrase counts when the key file is written and the store write fails", async () => {
    const world = await makeWorld();
    const restore = await failStoreWrites(world);
    const user = fakeUser();
    const run = await init(world, user.prompt);
    expect(run.code).toBe(1);
    expect(sinceCleared(user)).not.toContain(CREATED);
    expect(run.err).toContain(COUNTS);
    expect(run.err).toContain("made-up disk full");
    expect((await keys(world)).group.recovery).toBeDefined();
    restore();
    expect((await init(world, fakeUser().prompt)).out).toContain("Sync keys already exist.");
    expect(await storedTypes(world)).toEqual(["device-add/v1", "key-epoch/v1"]);
  });

  // Windows has no directory permission to take away.
  it.skipIf(process.platform === "win32")("says the phrase does not count when the key file write fails", async () => {
    const world = await makeWorld();
    const user = fakeUser({ beforeLastWord: () => chmod(world.ctx.paths.keysDir, 0o500) });
    const run = await init(world, user.prompt).finally(() => chmod(world.ctx.paths.keysDir, 0o700));
    expect(run.code).toBe(1);
    sinceCleared(user);
    expect(run.err).toContain(DOES_NOT_COUNT);
    expect((await keys(world)).group.recovery).toBeUndefined();
  });

  it("says the phrase does not count when another run made the keys meanwhile", async () => {
    const world = await makeWorld();
    const other = createSyncSetup(world.ctx.paths, "made-up other");
    const user = fakeUser({ beforeLastWord: () => other.draft((draft) => draft.commit()) });
    const run = await init(world, user.prompt);
    expect(run.code).toBe(1);
    sinceCleared(user);
    expect(run.err).toContain(DOES_NOT_COUNT);
  });

  it("does not guess when the key file cannot be read afterwards", async () => {
    const world = await makeWorld();
    const user = fakeUser({ beforeLastWord: () => writeFile(world.ctx.paths.deviceKeys, "{") });
    const run = await init(world, user.prompt);
    expect(run.code).toBe(1);
    sinceCleared(user);
    expect(run.err).toContain(UNKNOWN);
    expect(await readFile(world.ctx.paths.deviceKeys, "utf8")).toBe("{");
  });

  it("says the words do not count after three wrong attempts", async () => {
    const world = await makeWorld();
    const run = await init(world, fakeUser({ wrong: 9 }).prompt);
    expect(run.out).toContain('The words shown do not count. Run "facta init" again to get a new phrase.');
  });

  // Ctrl-C and Ctrl-D at a question both close the input.
  it("says the words do not count when the user stops before confirming", async () => {
    const world = await makeWorld();
    const user = fakeUser();
    const stops: Prompt = {
      ...user.prompt,
      ask: (question) => (question.startsWith("Word ") ? Promise.reject(new PromptClosedError()) : user.prompt.ask(question)),
    };
    const run = await init(world, stops);
    expect(run.code).toBe(1);
    expect(user.words().size).toBe(24);
    expect(run.err).toContain(UNCONFIRMED);
    expect((await keys(world)).group.recovery).toBeUndefined();
  });
});
