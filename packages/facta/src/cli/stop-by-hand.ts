/* What to tell the user when a daemon is in the way: Facta never kills one by its pid. */

export const stopByHand = (pid: number | null): string =>
  `Stop the running Facta daemon${pid === null ? "" : ` (pid ${pid})`}, then start a new agent session.`;
