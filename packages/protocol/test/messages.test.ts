import { describe, expect, it } from "vitest";
import type { ZodType } from "zod";
import { b64uEncode } from "../src/encoding.ts";
import * as msg from "../src/messages/index.ts";
import { API_PREFIX, PROTOCOL_HEADER, WIRE_PROTOCOL_VERSION } from "../src/version.ts";
import { goldenHeaders } from "./golden.ts";

const bytes = (n: number, fill: number): string => b64uEncode(new Uint8Array(n).fill(fill));
const uuid = (n: number): string => `01900000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const header = goldenHeaders()[0]?.header ?? {};
const deviceId = String(header["deviceId"]);
const syncGroupId = String(header["syncGroupId"]);
const signature = bytes(64, 9);
const genesis = { type: "facta-group-genesis", syncGroupId, recoverySignKey: bytes(32, 5), createdAtMs: 1_767_225_600_000, signature };
const manifest = { v: 1, snapshotId: uuid(1), syncGroupId, producerDeviceId: deviceId };

interface Case {
  readonly name: string;
  readonly schema: ZodType;
  readonly valid: unknown;
  readonly invalid: unknown;
}

const CASES: readonly Case[] = [
  { name: "ErrorResponse", schema: msg.ErrorResponseSchema, valid: { error: { code: "not-found", message: "no such op", opId: uuid(1) } }, invalid: { error: { code: "teapot", message: "x" } } },
  { name: "GroupGenesis", schema: msg.GroupGenesisSchema, valid: genesis, invalid: { ...genesis, type: "other" } },
  { name: "CreateGroupRequest", schema: msg.CreateGroupRequestSchema, valid: { genesis, headers: [header] }, invalid: { genesis, headers: [] } },
  { name: "CreateGroupResponse", schema: msg.CreateGroupResponseSchema, valid: { syncGroupId }, invalid: { syncGroupId: "short" } },
  { name: "PushHeadersRequest", schema: msg.PushHeadersRequestSchema, valid: { headers: [header] }, invalid: { headers: [] } },
  { name: "PushHeadersResponse", schema: msg.PushHeadersResponseSchema, valid: { accepted: [uuid(1)], duplicate: [] }, invalid: { accepted: ["nope"], duplicate: [] } },
  { name: "HeadersQuery", schema: msg.HeadersQuerySchema, valid: { since: { [deviceId]: String(header["hlc"]) }, limit: 500 }, invalid: { since: {}, limit: 5001 } },
  { name: "HeadersPage", schema: msg.HeadersPageSchema, valid: { headers: [header], more: false }, invalid: { headers: [header] } },
  { name: "DeleteBodiesRequest", schema: msg.DeleteBodiesRequestSchema, valid: { opIds: [uuid(1), uuid(2)] }, invalid: { opIds: [uuid(1), uuid(1)] } },
  { name: "DeleteBodiesResponse", schema: msg.DeleteBodiesResponseSchema, valid: { deleted: [uuid(1)], alreadyGone: [], unknown: [uuid(2)] }, invalid: { deleted: [uuid(1)] } },
  { name: "SnapshotUploadHead", schema: msg.SnapshotUploadHeadSchema, valid: { manifest: { ...manifest, extra: "kept" }, signature, more: 1 }, invalid: { manifest: { ...manifest, v: 2 }, signature } },
  { name: "LatestSnapshotsResponse", schema: msg.LatestSnapshotsResponseSchema, valid: { snapshots: [{ id: uuid(1), manifest: { any: "thing" }, signature, size: 10 }] }, invalid: { snapshots: [1, 2, 3].map((n) => ({ id: uuid(n), manifest: {}, signature, size: 1 })) } },
  { name: "RecoveryLookupRequest", schema: msg.RecoveryLookupRequestSchema, valid: {}, invalid: { extra: 1 } },
  { name: "RecoveryLookupResponse", schema: msg.RecoveryLookupResponseSchema, valid: { syncGroupIds: [syncGroupId] }, invalid: { syncGroupIds: ["x"] } },
  { name: "CreateMailboxResponse", schema: msg.CreateMailboxResponseSchema, valid: { mailboxId: "0123456789ABCDEFGHJKMNPQRS", expiresAtMs: 1 }, invalid: { mailboxId: "0123456789ABCDEFGHJKMNPQRI", expiresAtMs: 1 } },
  { name: "PairingCommit", schema: msg.PairingCommitSchema, valid: { v: 1, commitment: bytes(32, 1) }, invalid: { v: 1, commitment: bytes(16, 1) } },
  { name: "PairingNonce", schema: msg.PairingNonceSchema, valid: { v: 1, nonce: bytes(32, 2) }, invalid: { v: 2, nonce: bytes(32, 2) } },
  { name: "PairingReveal", schema: msg.PairingRevealSchema, valid: { v: 1, kemPublicKey: bytes(1216, 3) }, invalid: { v: 1, kemPublicKey: bytes(1120, 3) } },
  { name: "PairingEncap", schema: msg.PairingEncapSchema, valid: { v: 1, cipherText: bytes(1120, 4) }, invalid: { v: 1, cipherText: bytes(1216, 4) } },
  { name: "PairingSealed", schema: msg.PairingSealedSchema, valid: { v: 1, nonce: bytes(24, 5), ciphertext: "abc" }, invalid: { v: 1, nonce: bytes(12, 5), ciphertext: "abc" } },
  { name: "PairingAbort", schema: msg.PairingAbortSchema, valid: { v: 1, reason: "timeout" }, invalid: { v: 1, reason: "bored" } },
  { name: "PairingIdentity", schema: msg.PairingIdentitySchema, valid: { deviceId, kemPublicKey: bytes(1216, 6), deviceName: "laptop" }, invalid: { deviceId, kemPublicKey: bytes(1216, 6), deviceName: "" } },
  {
    name: "PairingGrant",
    schema: msg.PairingGrantSchema,
    valid: {
      type: "facta-pairing-grant", syncGroupId, grantorDeviceId: deviceId, deviceAddOpId: uuid(2),
      recovery: { signPublicKey: bytes(32, 7), kemPublicKey: bytes(1216, 7) }, currentEpochId: uuid(3),
      epochs: [{ epochId: uuid(3), wrapped: "wrapped" }], signature,
    },
    invalid: {
      type: "facta-pairing-grant", syncGroupId, grantorDeviceId: deviceId, deviceAddOpId: uuid(2),
      recovery: { signPublicKey: bytes(32, 7), kemPublicKey: bytes(1216, 7) }, currentEpochId: uuid(3),
      epochs: [], signature,
    },
  },
];

describe("wire message schemas", () => {
  it.each(CASES)("$name round-trips through JSON", ({ schema, valid }) => {
    const parsed = schema.parse(JSON.parse(JSON.stringify(valid)));
    expect(parsed).toEqual(valid);
  });

  it.each(CASES)("$name rejects an invalid example", ({ schema, invalid }) => {
    expect(schema.safeParse(invalid).success).toBe(false);
  });

  it.each(CASES.filter((c) => c.name !== "SnapshotUploadHead"))("$name rejects an unknown key", ({ schema, valid }) => {
    expect(schema.safeParse({ ...(valid as object), surprise: 1 }).success).toBe(false);
  });
});

describe("limits", () => {
  it("caps header batches at 1000 and group creation at 10", () => {
    expect(msg.PushHeadersRequestSchema.safeParse({ headers: Array.from({ length: 1000 }, () => header) }).success).toBe(true);
    expect(msg.PushHeadersRequestSchema.safeParse({ headers: Array.from({ length: 1001 }, () => header) }).success).toBe(false);
    expect(msg.CreateGroupRequestSchema.safeParse({ genesis, headers: Array.from({ length: 11 }, () => header) }).success).toBe(false);
  });

  it("caps the frontier at 1000 keys and the page limit at 1..5000", () => {
    const hlc = String(header["hlc"]);
    const frontier = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [b64uEncode(Uint8Array.from({ length: 32 }, (_, j) => (j === 0 ? i & 255 : j === 1 ? i >> 8 : 0))), hlc]));
    expect(msg.HeadersQuerySchema.safeParse({ since: frontier(1000) }).success).toBe(true);
    expect(msg.HeadersQuerySchema.safeParse({ since: frontier(1001) }).success).toBe(false);
    expect(msg.HeadersQuerySchema.safeParse({ since: {}, limit: 0 }).success).toBe(false);
    expect(msg.HeadersQuerySchema.safeParse({ since: {}, limit: 5000 }).success).toBe(true);
  });

  it("keeps the snapshot list to at most two", () => {
    const entry = { id: uuid(1), manifest: {}, signature, size: 1 };
    expect(msg.LatestSnapshotsResponseSchema.safeParse({ snapshots: [entry, entry] }).success).toBe(true);
    expect(msg.LatestSnapshotsResponseSchema.safeParse({ snapshots: [] }).success).toBe(true);
  });

  it("lists the pairing slots in protocol order", () => {
    expect(msg.PAIRING_SLOTS).toEqual(["j-commit", "a-reveal", "j-reveal", "a-encap", "j-nonce", "j-identity", "a-grant", "a-abort", "j-abort"]);
  });

  it("reveals the joiner's key in j-reveal and takes no nonce with it", () => {
    const kemPublicKey = b64uEncode(new Uint8Array(1216));
    const nonce = b64uEncode(new Uint8Array(32));
    expect(msg.PairingRevealSchema.safeParse({ v: 1, kemPublicKey }).success).toBe(true);
    expect(msg.PairingRevealSchema.safeParse({ v: 1, kemPublicKey, nonce }).success).toBe(false);
  });

  it("takes a 32-byte nonce and nothing else in a nonce message (a-reveal and j-nonce)", () => {
    const nonce = b64uEncode(new Uint8Array(32));
    expect(msg.PairingNonceSchema.safeParse({ v: 1, nonce }).success).toBe(true);
    expect(msg.PairingNonceSchema.safeParse({ v: 1, nonce: b64uEncode(new Uint8Array(31)) }).success).toBe(false);
    expect(msg.PairingNonceSchema.safeParse({ v: 1, nonce, kemPublicKey: "made-up" }).success).toBe(false);
  });

  it("lists every error code", () => {
    expect(msg.ERROR_CODES).toHaveLength(16);
  });
});

describe("version", () => {
  it("pins the wire version, prefix and header name", () => {
    expect(WIRE_PROTOCOL_VERSION).toBe(1);
    expect(API_PREFIX).toBe("/v1");
    expect(PROTOCOL_HEADER).toBe("facta-protocol");
  });
});
