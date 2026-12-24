import type { Frontier } from "../op/types.ts";

/** The frontier after `headers`: the highest hlc per device. A new object; `frontier` is not edited. */
export function advanceFrontier(
  frontier: Frontier,
  headers: readonly { readonly deviceId: string; readonly hlc: string }[],
): Frontier {
  return headers.reduce<Frontier>((next, { deviceId, hlc }) => {
    const seen = next[deviceId];
    return seen !== undefined && seen >= hlc ? next : { ...next, [deviceId]: hlc };
  }, { ...frontier });
}
