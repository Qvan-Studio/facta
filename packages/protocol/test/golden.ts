import type { TrustHeader } from "../src/trust.ts";
import { loadGolden } from "../src/testing/index.ts";

/* Typed views of the golden files for this package's tests. */

export interface GoldenHeader {
  readonly name: string;
  readonly signer: string;
  readonly unsigned: Record<string, string | number>;
  readonly signingInputHex: string;
  readonly header: Record<string, string | number>;
}

export interface GoldenRequest {
  readonly name: string;
  readonly signer: string;
  readonly method: string;
  readonly path: string;
  readonly bodyHex: string;
  readonly timestamp: number;
  readonly nonce: string;
  readonly bodySha256: string;
  readonly signingInputHex: string;
  readonly signature: string;
}

export interface GoldenTrust {
  readonly name: string;
  readonly root: { readonly recoveryKey: string };
  readonly headers: readonly Record<string, string>[];
  readonly expected: {
    readonly recoveryKey: string;
    readonly knownSigners: string[];
    readonly trusted: string[];
    readonly ignored: string[];
  };
}

export const goldenKeys = (): Record<string, { seedHex: string; publicKey: string }> =>
  loadGolden("keys") as Record<string, { seedHex: string; publicKey: string }>;
export const goldenHeaders = (): GoldenHeader[] => loadGolden("headers") as GoldenHeader[];
export const goldenInvalidHeaders = (): { name: string; reason: string; header: unknown }[] =>
  loadGolden("invalid-headers") as { name: string; reason: string; header: unknown }[];
export const goldenRequests = (): GoldenRequest[] => loadGolden("requests") as GoldenRequest[];
export const goldenTrust = (): GoldenTrust[] => loadGolden("trust") as GoldenTrust[];

/** The golden trust headers are plain string records; this is the one cast from JSON to the type. */
export const asTrustHeaders = (headers: readonly Record<string, string>[]): TrustHeader[] => headers as never;
