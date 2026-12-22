import type { Logger } from "./log.ts";

/**
 * `work`'s value if it settles within `ms`, else null. The work is not cancelled: its late result is
 * dropped, and a late failure is logged by name (the message may quote the input).
 */
export async function beforeDeadline<T>(work: Promise<T>, ms: number, log: Logger): Promise<{ value: T } | null> {
  let timer: NodeJS.Timeout | undefined;
  let expired = false;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve(null);
    }, ms);
  });
  work.catch((error: unknown) => {
    if (expired) log.warn("call failed after its deadline", { errName: error instanceof Error ? error.name : "unknown" });
  });
  try {
    return await Promise.race([work.then((value) => ({ value })), deadline]);
  } finally {
    clearTimeout(timer);
  }
}
