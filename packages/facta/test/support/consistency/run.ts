import { expect } from "vitest";
import type { MemoryId } from "../../../src/core/op/ids.ts";
import type { Op } from "../../../src/core/op/types.ts";
import type { Store } from "../../../src/core/ports/index.ts";
import type { SqliteDriver } from "../../../src/adapters/sqlite/driver.ts";
import { apply } from "../../contract/harness.ts";
import { expire, forget, pin, remember, revise, supersede, touch, trim } from "../ops.ts";
import { allProblems } from "../sqlite-invariants.ts";
import { bagOfWordsVector } from "../vectors.ts";
import { FINGERPRINTS, type Command } from "./commands.ts";

/*
 * Drives the SQLite store and an in-memory twin with the same commands, straight through the store
 * port (`transact` + `applyOpsInTx`, `vectors.set`, `vectors.pending`), and checks the store's
 * consistency invariants after every command. The twin is the reference for what the rows say.
 */

export interface World {
  readonly store: Store; // SQLite
  readonly twin: Store; // in-memory reference
  readonly raw: SqliteDriver; // a second connection for the invariant queries
  readonly ids: MemoryId[]; // every version created so far
  clock: number; // the next op's wall time
}

const CLOCK_STEP = 10;
const FIRST_AT = Date.UTC(2026, 0, 1);

export const newWorld = (store: Store, twin: Store, raw: SqliteDriver): World => ({
  store,
  twin,
  raw,
  ids: [],
  clock: FIRST_AT,
});

const pick = (world: World, index: number): MemoryId | undefined =>
  world.ids.length === 0 ? undefined : world.ids[index % world.ids.length];

/** Builds the op a command stands for; undefined when it has nothing to act on yet. */
function opFor(world: World, command: Command, at: number): Op | undefined {
  switch (command.kind) {
    case "remember": {
      const op = remember({ text: command.text, scope: command.scope }, { at });
      world.ids.push(op.opId);
      return op;
    }
    case "revise": {
      const prev = pick(world, command.target);
      if (prev === undefined) return undefined;
      const op = revise(prev, { text: command.text }, { at });
      world.ids.push(op.opId);
      return op;
    }
    case "set":
    case "embed":
    case "recordUsage":
      return undefined;
    default:
      return chainOp(world, command, at);
  }
}

function chainOp(world: World, command: Exclude<Command, { kind: "remember" | "revise" | "set" | "embed" | "recordUsage" }>, at: number): Op | undefined {
  const target = pick(world, command.kind === "supersede" ? command.old : command.target);
  if (target === undefined) return undefined;
  switch (command.kind) {
    case "forget":
      return forget(target, [target], { at });
    case "pin":
      return pin(target, command.value, { at });
    case "expire":
      return expire(target, at, { at });
    case "touch":
      return touch(target, "used", { at });
    case "trim":
      return trim(target, { at });
    case "supersede": {
      const next = pick(world, command.next);
      return next === undefined || next === target ? undefined : supersede(target, next, { at });
    }
  }
}

async function textOf(world: World, id: MemoryId): Promise<string> {
  return (await world.store.memories.get(id))?.content?.text ?? "unknown";
}

/** The deterministic vector of a version for a fingerprint: a function of its text only. */
function vectorFor(text: string, fingerprint: 0 | 1): Float32Array {
  return bagOfWordsVector(text, FINGERPRINTS[fingerprint].dimensions);
}

async function setOn(world: World, id: MemoryId, fingerprint: 0 | 1, text: string): Promise<void> {
  const vector = vectorFor(text, fingerprint);
  const name = FINGERPRINTS[fingerprint].fingerprint;
  const stored = await world.store.vectors.set(id, name, vector);
  expect(await world.twin.vectors.set(id, name, vector)).toBe(stored);
}

async function execute(world: World, command: Command): Promise<void> {
  world.clock += CLOCK_STEP;
  if (command.kind === "set") {
    const id = pick(world, command.target) ?? "0197a000-0000-7000-8000-000000000000"; // unknown ids are skipped
    return setOn(world, id, command.fingerprint, await textOf(world, id));
  }
  if (command.kind === "embed") {
    const name = FINGERPRINTS[command.fingerprint].fingerprint;
    for (const job of await world.store.vectors.pending(name, command.limit)) {
      await setOn(world, job.id, command.fingerprint, job.text);
    }
    return;
  }
  if (command.kind === "recordUsage") {
    const id = pick(world, command.target);
    if (id !== undefined) await Promise.all([world.store, world.twin].map((s) => s.usage.recordUsage([id], world.clock)));
    return;
  }
  const op = opFor(world, command, world.clock);
  if (op !== undefined) await Promise.all([world.store, world.twin].map((s) => apply(s, op)));
}

// ---- I5: unchanged content keeps its vector bytes ----

function vectorBytes(raw: SqliteDriver): Map<string, string> {
  const rows = raw.prepare("SELECT fingerprint, table_name FROM vec_indexes").all<{ fingerprint: string; table_name: string }>();
  const bytes = new Map<string, string>();
  for (const { fingerprint, table_name } of rows) {
    for (const row of raw.prepare(`SELECT rowid AS seq, embedding FROM ${table_name}`).all<{ seq: number; embedding: Uint8Array }>()) {
      bytes.set(`${fingerprint}#${row.seq}`, Buffer.from(row.embedding).toString("hex"));
    }
  }
  return bytes;
}

/** A vector may only disappear with its content (or its whole fingerprint, once retired). */
function lostVectorProblems(raw: SqliteDriver, before: Map<string, string>, after: Map<string, string>): string[] {
  const problems: string[] = [];
  for (const [key, bytes] of before) {
    const [fingerprint = "", seq = ""] = key.split("#");
    const now = after.get(key);
    if (now !== undefined) {
      if (now !== bytes) problems.push(`I5 vector ${key} changed without a content change`);
      continue;
    }
    const retired = raw.prepare("SELECT 1 AS x FROM vec_indexes WHERE fingerprint = ?").get(fingerprint) === undefined;
    const row = raw.prepare("SELECT text FROM memories WHERE seq = ?").get<{ text: string | null }>(Number(seq));
    if (!retired && row?.text !== null && row !== undefined) problems.push(`I5 vector ${key} lost although its content is kept`);
  }
  return problems;
}

async function expectSameAsTwin(world: World): Promise<void> {
  const heads = { statuses: ["live", "expired"] as ("live" | "expired")[] };
  const page = { limit: 200 };
  expect((await world.store.memories.heads(heads, page)).items).toEqual((await world.twin.memories.heads(heads, page)).items);
  const active = FINGERPRINTS[0].fingerprint;
  expect(await world.store.vectors.pending(active, 500)).toEqual(await world.twin.vectors.pending(active, 500));
}

/** Runs the commands, checking I1-I6 and the twin after each one. */
export async function runCommands(world: World, commands: readonly Command[]): Promise<void> {
  for (const command of commands) {
    const before = vectorBytes(world.raw);
    await execute(world, command);
    const problems = [...allProblems(world.raw), ...lostVectorProblems(world.raw, before, vectorBytes(world.raw))];
    expect(problems, JSON.stringify(command)).toEqual([]);
    await expectSameAsTwin(world);
  }
}
