import { sha256 } from "@noble/hashes/sha2.js";
import { canonicalBytes } from "../src/canonical.ts";
import { b64uEncode, toHex, utf8 } from "../src/encoding.ts";
import { SYNC_GROUP_ID } from "./golden-headers.ts";
import { signWith, type KeyName } from "./golden-keys.ts";

/* requests.json: made-up requests signed with the fixed test seeds. */

const TIMESTAMP_MS = 1_767_225_660_000;

interface RequestSpec {
  readonly name: string;
  readonly signer: KeyName;
  readonly method: string;
  readonly path: string;
  readonly body: Uint8Array;
  readonly nonceByte: number;
}

const SPECS: readonly RequestSpec[] = [
  { name: "empty-body", signer: "deviceA", method: "POST", path: "/v1/groups/ping", body: new Uint8Array(0), nonceByte: 0x11 },
  {
    name: "json-body",
    signer: "deviceB",
    method: "POST",
    path: `/v1/groups/${SYNC_GROUP_ID}/headers/query`,
    body: utf8('{"since":{},"limit":10}'),
    nonceByte: 0x22,
  },
  {
    name: "binary-body-recovery-signer",
    signer: "recovery",
    method: "POST",
    path: "/v1/groups",
    body: Uint8Array.from({ length: 64 }, (_, i) => (i * 5 + 3) & 0xff),
    nonceByte: 0x33,
  },
];

export function goldenRequests(): readonly Record<string, unknown>[] {
  return SPECS.map((spec, index) => {
    const fields = {
      method: spec.method,
      path: spec.path,
      bodySha256: b64uEncode(sha256(spec.body)),
      timestamp: TIMESTAMP_MS + index,
      nonce: b64uEncode(new Uint8Array(16).fill(spec.nonceByte)),
    };
    const input = canonicalBytes(fields);
    return {
      name: spec.name,
      signer: spec.signer,
      method: spec.method,
      path: spec.path,
      bodyHex: toHex(spec.body),
      timestamp: fields.timestamp,
      nonce: fields.nonce,
      bodySha256: fields.bodySha256,
      signingInputHex: toHex(input),
      signature: signWith(spec.signer, input),
    };
  });
}
