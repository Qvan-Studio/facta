import type { DeviceRow } from "../app/device-list.ts";

/* What `facta device remove <name|id-prefix>` means. */

export type Target =
  | { readonly kind: "one"; readonly row: DeviceRow }
  | { readonly kind: "none" }
  | { readonly kind: "many"; readonly rows: readonly DeviceRow[] };

/** Among the trusted devices: an exact name, or the start of an id. */
export function findDevice(rows: readonly DeviceRow[], target: string): Target {
  const found = rows.filter(
    (row) => row.status === "trusted" && (row.name === target || row.deviceId.startsWith(target)),
  );
  const [row] = found;
  if (row === undefined) return { kind: "none" };
  return found.length === 1 ? { kind: "one", row } : { kind: "many", rows: found };
}
