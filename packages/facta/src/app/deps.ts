import { z } from "zod";
import type { DeviceId, SyncGroupId } from "../core/op/ids.ts";
import type { Clock, Embedder, Store, StoreTx } from "../core/ports/index.ts";

export interface DeviceContext {
  readonly deviceId: DeviceId; // base64url Ed25519 public key (43 chars)
  readonly syncGroupId: SyncGroupId; // not written into ops; used when ops are sealed at first push
}

/** Asked inside a transaction that would delete: may this log still be deleted from? */
export type LogGate = (tx: StoreTx) => boolean;
/** Opened as a run starts, so that the gate can also tell what happened since. */
export type OpenLogGate = () => Promise<LogGate>;

export interface AppDeps {
  readonly store: Store;
  readonly embedder: Embedder;
  readonly clock: Clock;
  readonly device: DeviceContext;
  /** Guards prune where ops arrive from a relay (daemon/sync.ts). Absent: always open. */
  readonly logGate?: OpenLogGate;
}

/** Who is calling. Written into the content part's `origin` and shown in blame. */
export interface CallContext {
  readonly agent: string; // e.g. 'claude-code', 'codex', 'cli', 'viewer'; 1..64 chars [a-z0-9._-]
  readonly sessionId?: string; // the agent's session id when known; 1..128 chars
}

export const CallContextSchema: z.ZodType<CallContext> = z.strictObject({
  agent: z.string().regex(/^[a-z0-9._-]{1,64}$/),
  sessionId: z.exactOptional(z.string().min(1).max(128)),
});
