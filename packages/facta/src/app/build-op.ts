import { encodeHlc, type Hlc } from "../core/hlc.ts";
import { newUuidV7 } from "../core/op/ids.ts";
import type { MemoryContent, Op, Structure } from "../core/op/types.ts";
import { ClockAheadError } from "../core/ports/clock.ts";
import type { AppDeps } from "./deps.ts";
import { WritesBlockedError } from "./errors.ts";

const UUID_RANDOM_BYTES = 10;

function frozenCopy<T>(value: T): T {
  if (Array.isArray(value)) return Object.freeze(value.map(frozenCopy)) as T;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).map(([key, member]) => [key, frozenCopy(member)] as const);
    return Object.freeze(Object.fromEntries(entries)) as T;
  }
  return value;
}

function nextHlc(deps: Pick<AppDeps, "clock">): Hlc {
  try {
    return deps.clock.now();
  } catch (error) {
    if (error instanceof ClockAheadError) throw new WritesBlockedError(error);
    throw error;
  }
}

/**
 * The only place ops are constructed. Ops stay unsealed and unsigned locally; #32 seals them at
 * first push. A new memory's id is the opId of its Remember or Revise. Returns a deep-frozen copy.
 */
export function buildOp<S extends Structure>(deps: Pick<AppDeps, "clock" | "device">, structure: S, content: MemoryContent | null): Op<S> {
  const hlc = nextHlc(deps);
  const opId = newUuidV7(hlc.wallMs, deps.clock.randomBytes(UUID_RANDOM_BYTES));
  return frozenCopy({ opId, hlc: encodeHlc(hlc), deviceId: deps.device.deviceId, structure, content });
}
