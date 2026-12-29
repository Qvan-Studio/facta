import type { CreateGroupRequest, LatestSnapshotsResponse, OpHeader, SnapshotManifest } from "@qvan-studio/facta-protocol";
import type { Frontier } from "../op/types.ts";
import type { PairingMailbox } from "./pairing.ts";

/*
 * The Transport port: what a relay does for one device (docs/design.md, "Sync"). Headers are
 * signed plaintext and bodies are sealed bytes; nothing else ever crosses it. Whatever comes back
 * is untrusted and is verified by app/sync before it is used.
 */

export type BodyPart = "structure" | "content";

export type BodyResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" } // 404: not uploaded (yet)
  | { readonly kind: "gone" }; // 410: deleted by a signed deleteBodies

export interface PullPage {
  readonly headers: readonly OpHeader[]; // order-key ascending
  readonly more: boolean;
}
export interface PushResult {
  readonly accepted: readonly string[];
  readonly duplicate: readonly string[];
}
/** As listed: the manifest has the right shape, and nothing else about it is checked. */
export type SnapshotListing = Omit<LatestSnapshotsResponse["snapshots"][number], "manifest"> & {
  readonly manifest: SnapshotManifest;
};

export interface RequestSigner {
  readonly publicKey: string;
  sign(message: Uint8Array): string;
}

export interface Transport {
  /** The same group, with requests signed by `signer`. */
  as(signer: RequestSigner): Transport;
  /** The groups whose current recovery key is `signer`; [] when the relay knows none. */
  lookupGroups(signer: RequestSigner): Promise<readonly string[]>;
  /** `createToken` is for a relay that asks for one before it creates a group; no other call has it. */
  createGroup(request: CreateGroupRequest, createToken?: string): Promise<"created" | "exists">;
  pushHeaders(headers: readonly OpHeader[]): Promise<PushResult>;
  pullHeaders(since: Frontier, limit: number): Promise<PullPage>;
  putBody(opId: string, part: BodyPart, bytes: Uint8Array): Promise<void>;
  getBody(opId: string, part: BodyPart): Promise<BodyResult>;
  deleteBodies(opIds: readonly string[]): Promise<void>;
  putSnapshot(id: string, bytes: Uint8Array): Promise<void>;
  latestSnapshots(): Promise<readonly SnapshotListing[]>;
  getSnapshot(id: string): Promise<Uint8Array>;
  /** Unsigned: usable before this device is in any group. */
  readonly pairing: PairingMailbox;
}

export type TransportErrorKind =
  | "offline"
  | "rate-limited"
  | "over-quota"
  | "unauthorized"
  | "forbidden"
  | "not-found"
  | "conflict"
  | "out-of-order"
  | "hash-mismatch"
  | "gone" // putBody only: the body was deleted
  | "payload-too-large"
  | "server"
  | "bad-response";

/**
 * A transfer that had begun and did not finish: it ran into its time limit (ours, or the relay's
 * 408), or the connection was cut. Absent when the relay was never reached.
 */
export type Interruption = "timed-out" | "cut-off";

/** `message` is our own text: it never carries request data or what the relay wrote. */
export class TransportError extends Error {
  readonly kind: TransportErrorKind;
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  /** The header the relay refused, when it named one. */
  readonly opId: string | undefined;
  readonly interrupted: Interruption | undefined;
  /** On a 401: this device's clock is off from the relay's, which explains the refusal by itself. */
  readonly clockOff: boolean | undefined;

  constructor(
    kind: TransportErrorKind,
    message: string,
    status?: number,
    retryAfterMs?: number,
    opId?: string,
    interrupted?: Interruption,
    clockOff?: boolean,
  ) {
    super(message);
    this.name = "TransportError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.opId = opId;
    this.interrupted = interrupted;
    this.clockOff = clockOff;
  }
}
