/** Milliseconds since the Unix epoch. Injected so tests can move time. */
export type Now = () => number;

export const systemNow: Now = () => Date.now();
