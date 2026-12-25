import type { OpHeader } from "../../core/op/header.ts";
import { classify, type Run } from "./classify.ts";
import { fetchAndOpen } from "./fetch-and-open.ts";
import type { Opened, Outcome, SyncDeps } from "./types.ts";
import { outranked, screen, type Screening } from "./verify-header.ts";

/*
 * One page of headers to outcomes. Trust headers go first, one at a time, so the signers they admit
 * are known to the rest; the other bodies are fetched a few at a time. A transport error cuts the
 * page at the first header it left undone: the prefix is still good.
 */

const IN_FLIGHT = 4;
const SCREENED_PER_TURN = 25;

/** Screening is CPU work between microtasks: hand the event loop back so the daemon stays live. */
async function breathe(index: number): Promise<void> {
  if (index > 0 && index % SCREENED_PER_TURN === 0) await new Promise<void>((resolve) => setImmediate(resolve));
}

export interface PageResult {
  /** Outcomes for a prefix of the headers, in their order. */
  readonly outcomes: readonly Outcome[];
  readonly error?: unknown;
}

function fetchOnce(deps: SyncDeps, run: Run, header: OpHeader): Promise<Opened> {
  run.fetched.add(header.opId);
  return fetchAndOpen(deps, header);
}

interface Slot {
  outcome?: Outcome | Opened;
}

interface Stop {
  at: number;
  error?: unknown;
}

function stopAt(stop: Stop, index: number, error: unknown): void {
  if (index >= stop.at) return;
  stop.at = index;
  stop.error = error;
}

async function trustPass(deps: SyncDeps, screening: Screening, headers: readonly OpHeader[], slots: Slot[], stop: Stop) {
  for (const [index, header] of headers.entries()) {
    await breathe(index);
    if (header.trustType === undefined) continue;
    try {
      const settled = await screen(deps, screening, header);
      const found = settled ?? (await classify(deps, screening.run, await fetchOnce(deps, screening.run, header)));
      (slots[index] as Slot).outcome = found;
    } catch (error) {
      return stopAt(stop, index, error);
    }
  }
}

/** Screens in order, then fetches the headers still open, `IN_FLIGHT` at a time. */
async function fetchPass(deps: SyncDeps, screening: Screening, headers: readonly OpHeader[], slots: Slot[], stop: Stop) {
  const open: number[] = [];
  for (const [index, header] of headers.entries()) {
    await breathe(index);
    if (header.trustType !== undefined || index >= stop.at) continue;
    const settled = await screen(deps, screening, header);
    if (settled === null) open.push(index);
    else (slots[index] as Slot).outcome = settled;
  }
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let index = open[next++]; index !== undefined && index < stop.at; index = open[next++]) {
      try {
        (slots[index] as Slot).outcome = await fetchOnce(deps, screening.run, headers[index] as OpHeader);
      } catch (error) {
        stopAt(stop, index, error);
      }
    }
  };
  await Promise.all(Array.from({ length: IN_FLIGHT }, worker));
}

export async function openPage(deps: SyncDeps, screening: Screening, headers: readonly OpHeader[]): Promise<PageResult> {
  const slots: Slot[] = headers.map(() => ({}));
  const stop: Stop = { at: headers.length };
  await trustPass(deps, screening, headers, slots, stop);
  await fetchPass(deps, screening, headers, slots, stop);
  const outcomes: Outcome[] = [];
  // In header order, so an op is classified after the ones it depends on.
  for (const { outcome } of slots.slice(0, stop.at)) {
    const found = outcome as Outcome | Opened;
    outcomes.push(found.kind === "opened" ? await classify(deps, screening.run, found) : outranked(screening, found));
  }
  return stop.error === undefined ? { outcomes } : { outcomes, error: stop.error };
}
