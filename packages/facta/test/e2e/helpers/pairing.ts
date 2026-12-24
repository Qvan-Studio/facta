import { hasExited, exitOf, waitFor, type Started } from "./processes.ts";
import type { Replica } from "./replica.ts";

/* `facta pair` on one device and `facta join` on the other, without a terminal: both print the digits and wait for `y`. */

const STEP_WITHIN_MS = 60_000;

async function lineFrom(started: Started, what: string, line: RegExp): Promise<string> {
  let found: string | undefined;
  await waitFor(what, STEP_WITHIN_MS, () => {
    found = line.exec(started.output.stdout)?.[1];
    if (found === undefined && hasExited(started.child)) throw new Error(`no ${what}: ${started.output.stderr}`);
    return found !== undefined;
  });
  return found as string;
}

/** Returns the digits each side showed. Both are confirmed only when they are equal. */
export async function pair(a: Replica, b: Replica, relayUrl: string): Promise<{ readonly a: string; readonly b: string }> {
  const pairing = a.start(["pair"]);
  const code = await lineFrom(pairing, "pairing code", /^FACTA_PAIR_CODE=([0-9A-Z]{26})$/m);
  const joining = b.start(["join", code, "--relay", relayUrl]);
  const digits = /^FACTA_SAS=(\d{6})$/m;
  const shown = { a: await lineFrom(pairing, "digits of pair", digits), b: await lineFrom(joining, "digits of join", digits) };
  const answer = shown.a === shown.b ? "y\n" : "n\n";
  const ended = [exitOf(pairing, "facta pair", STEP_WITHIN_MS), exitOf(joining, "facta join", STEP_WITHIN_MS)];
  for (const { child } of [pairing, joining]) child.stdin?.write(answer);
  const codes = await Promise.all(ended);
  if (codes.some((exit) => exit !== 0)) {
    throw new Error(`pair and join exited ${codes.join(" and ")}: ${pairing.output.stderr} ${joining.output.stderr}`);
  }
  return shown;
}
