# @qvan-studio/facta-protocol

The one wire contract the Facta client (`packages/facta`) and the relay (`packages/relay`) share.
It imports no other workspace package and no Node built-ins (except `src/testing/` and `scripts/`).
Everything in `src/` is pure.

## What it exports

| Entry | Contents |
|---|---|
| `@qvan-studio/facta-protocol` | `OpHeader` and `OpHeaderSchema`, `canonicalize` (RFC 8785), `headerSigningInput`, `requestSigningInput` and the auth headers, strict Ed25519 `verify*` functions, `replayTrust` (with `replayAccess` and `applyTrustStep`, the relay's incremental form), a zod schema for every relay wire message, the snapshot format (`SnapshotBlobSchema`, `manifestSigningBytes`, `merkleRoot`), `WIRE_PROTOCOL_VERSION` |
| `@qvan-studio/facta-protocol/testing` | `loadGolden(name)`, `goldenSeed(name)`: the frozen golden vectors, for test suites |

Signing is not here. The client signs through its Crypto port; the relay never signs.
The client core imports this package's types only (`import type`), never values.

## Decided encodings

| Value | Encoding |
|---|---|
| Binary (hashes, keys, signatures, nonces, ids) | base64url, no padding, strict decode (reject `=`, characters outside `A-Z a-z 0-9 - _`, non-zero trailing bits) |
| `opId` | UUIDv7, lowercase, `8-4-4-4-12` |
| `hlc` | `wallMs.toString(36).padStart(9,'0') + '-' + counter.toString(36).padStart(4,'0')` |
| `deviceId` | base64url of the device's 32-byte Ed25519 public key (43 characters). The device id is the signing key |
| `syncGroupId` | base64url of 16 random bytes (22 characters) |
| `structureHash`, `contentHash` | base64url of SHA-256 over the part's ciphertext blob as stored on the relay (43 characters) |
| `signature` | base64url of a 64-byte Ed25519 signature (86 characters) |
| Timestamps in requests | integer milliseconds since the Unix epoch |
| Pairing mailbox id | 16 random bytes as Crockford base32, uppercase, 26 characters, alphabet `0123456789ABCDEFGHJKMNPQRSTVWXYZ`, read as a 128-bit big-endian number (the ULID layout, so the first character is at most `7`); input is normalized (uppercase, strip `-` and spaces, `O` to `0`, `I`/`L` to `1`) |

Signed bytes: a header is signed over `utf8(JCS(header without signature))`; a request over
`utf8(JCS({ method, path, bodySha256, timestamp, nonce }))`. Ed25519 verification is strict RFC 8032
(`zip215: false`). That is a wire decision: changing it splits verifiers.

## Snapshots

`src/snapshot.ts` and `src/merkle.ts`. A blob is UTF-8 JSON:
`{ manifest, signature, headers, structures, heads }`, with `headers` sorted by order key,
`structures` the sealed structure part of each (base64url, same index) and `heads` a sealed section
whose plaintext is `{ "v": 1, "heads": [{ "opId", "contentHash" }] }` sorted by `opId`
(`Crypto.seal` with the snapshot id as `opId` and part name `snapshot-heads`; its plaintext may be
far larger than an op part's, bounded by the snapshot's own size).

The producer signs `utf8("facta/snapshot/v1") || 0x00 || utf8(JCS(manifest))`. The manifest carries
`merkleRoot` over the headers: leaf `SHA-256(0x00 || utf8(JCS(header with signature)))`, node
`SHA-256(0x01 || left || right)`, the odd last node of a level promoted unchanged, an empty list
refused. `MAX_SNAPSHOT_BYTES` is 64 MiB. `decodeSnapshot` checks shape only, never trust.

## Golden vectors (frozen)

`test/golden/*.json` are generated once by `scripts/gen-golden.ts` from fixed, obviously fake,
low-entropy seeds, and listed with their SHA-256 in `test/golden/MANIFEST.sha256`. The relay and
client test suites load the same files and must produce byte-identical results.

**Freezing rule: golden files change only in a pull request that also bumps
`WIRE_PROTOCOL_VERSION` or explains why the wire bytes did not change.** `test/golden-manifest.test.ts`
fails if a file's SHA-256 differs from the manifest, so an accidental regeneration is caught.

```
bun run --cwd packages/protocol golden:generate            # refuses to overwrite existing files
bun run --cwd packages/protocol golden:generate -- --force # deliberate regeneration (see the rule above)
```

The generator uses this package's own `canonicalize`. The RFC 8785 expected values, the
`trust.json` results, the Merkle roots (spelled-out trees over `node:crypto`) and the snapshot
manifest's signing bytes are written by hand in the scripts, not produced by the code under test.
