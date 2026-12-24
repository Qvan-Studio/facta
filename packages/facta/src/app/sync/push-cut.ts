import { trustFieldsFor } from "../../core/op/header.ts";
import type { OutboxEntry } from "../../core/ports/index.ts";

/*
 * Where one request of the outbox ends (docs/design.md, "The sync client"). Trust ops travel apart
 * from ordinary ones, and a DeviceRemove never apart from the KeyEpoch after it: the relay's
 * reserve for a full group covers that epoch only in the same request.
 */

export const isTrust = (entry: OutboxEntry): boolean => trustFieldsFor(entry.op.structure).trustType !== undefined;

/** What the next request may hold: the leading run of trust ops alone, or the ordinary ops before the next one. */
export function nextUnit(outbox: readonly OutboxEntry[], limit: number): readonly OutboxEntry[] {
  const first = outbox[0];
  if (first === undefined) return [];
  const end = outbox.findIndex((entry) => isTrust(entry) !== isTrust(first));
  const run = end === -1 ? outbox : outbox.slice(0, end);
  if (run.length <= limit) return run;
  if (!isTrust(first)) return run.slice(0, limit);
  // Never cut between a DeviceRemove and its KeyEpoch.
  const lastEpoch = run.slice(0, limit).findLastIndex((entry) => entry.op.structure.type === "key-epoch/v1");
  return run.slice(0, lastEpoch === -1 ? limit : lastEpoch + 1);
}
