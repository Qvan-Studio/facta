import type { OpHeader } from "../op/header.ts";

/** One op as it is on the wire: the signed header and its sealed parts. */
export interface Envelope {
  readonly header: OpHeader;
  readonly structureCiphertext: Uint8Array; // kept forever
  readonly contentCiphertext: Uint8Array | null; // dropped after push completes, or absent
}
