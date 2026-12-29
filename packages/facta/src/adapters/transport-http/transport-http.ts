import {
  CreateGroupResponseSchema,
  DeleteBodiesResponseSchema,
  HeadersPageSchema,
  LatestSnapshotsResponseSchema,
  MAX_DELETE_OP_IDS,
  PushHeadersResponseSchema,
  SnapshotManifestSchema,
} from "@qvan-studio/facta-protocol";
import { TransportError, type BodyPart, type Transport } from "../../core/ports/index.ts";
import { relayError, type Reply } from "./errors.ts";
import { createHttpPairing } from "./pairing.ts";
import { lookupGroups, signedBy } from "./recovery.ts";
import { signedRequest, type RequestInput, type RequestOptions } from "./request.ts";

/* The Transport over HTTP: every request is signed with the device key. Nothing is logged. */

export interface HttpTransportOptions {
  readonly baseUrl: string; // https:, or http: on a loopback host only
  readonly syncGroupId: string;
  readonly deviceId: string; // signer of every request
  readonly sign: (message: Uint8Array) => string;
  readonly nowMs: () => number;
  readonly nonce: () => string; // 16 random bytes, base64url
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Shorter in tests, like the next one. */
  readonly uploadTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
}

const CREATE_TOKEN_HEADER = "facta-create-token";
const DEFAULT_TIMEOUT_MS = 30_000;
/** The relay gives a whole request 60 seconds to arrive, so a longer upload cannot succeed. */
const UPLOAD_TIMEOUT_MS = 60_000;
/** A snapshot is up to 64 MiB. */
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 128 * 1024 * 1024;
const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** The origin of a relay URL. The relay is served at the root, so a path or query is refused. */
function originOf(baseUrl: string): string {
  const refuse = new TypeError("the relay URL must be https://host[:port] (http: only for this machine)");
  if (!URL.canParse(baseUrl)) throw refuse;
  const url = new URL(baseUrl);
  const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
  const bare = url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "";
  if (!secure || !bare) throw refuse;
  return url.origin;
}

const encode = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

interface Schema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

interface Client {
  send(input: RequestInput): Promise<Reply>;
  fail(reply: Reply): TransportError;
  /** A 2xx JSON answer matching `schema`; anything else throws. */
  json<T>(schema: Schema<T>, input: Omit<RequestInput, "maxBytes">): Promise<T>;
  ok(input: Omit<RequestInput, "maxBytes">): Promise<void>;
}

function createClient(options: RequestOptions): Client {
  const fail = (reply: Reply): TransportError => relayError(reply, options.nowMs());
  const send = (input: RequestInput): Promise<Reply> => signedRequest(options, input);
  const success = async (input: Omit<RequestInput, "maxBytes">): Promise<Reply> => {
    const reply = await send({ ...input, maxBytes: MAX_JSON_BYTES });
    if (reply.status < 200 || reply.status >= 300) throw fail(reply);
    return reply;
  };
  return {
    send,
    fail,
    ok: async (input) => void (await success(input)),
    async json(schema, input) {
      const { status, bytes } = await success(input);
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        throw new TransportError("bad-response", "the relay's answer is not JSON", status);
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) throw new TransportError("bad-response", "the relay's answer does not match the protocol", status);
      return parsed.data;
    },
  };
}

type Ops = Pick<Transport, "createGroup" | "pushHeaders" | "pullHeaders" | "deleteBodies">;

function headerOps(client: Client, base: string): Ops {
  return {
    async createGroup(request, createToken) {
      const headers = createToken === undefined ? {} : { headers: { [CREATE_TOKEN_HEADER]: createToken } };
      try {
        await client.json(CreateGroupResponseSchema, { method: "POST", path: "/v1/groups", body: encode(request), ...headers });
        return "created";
      } catch (error) {
        if (error instanceof TransportError && error.status === 409) return "exists";
        throw error;
      }
    },
    pushHeaders: (headers) =>
      client.json(PushHeadersResponseSchema, { method: "POST", path: `${base}/headers`, body: encode({ headers }) }),
    pullHeaders: (since, limit) =>
      client.json(HeadersPageSchema, { method: "POST", path: `${base}/headers/query`, body: encode({ since, limit }) }),
    async deleteBodies(opIds) {
      for (let at = 0; at < opIds.length; at += MAX_DELETE_OP_IDS) {
        const body = encode({ opIds: opIds.slice(at, at + MAX_DELETE_OP_IDS) });
        await client.json(DeleteBodiesResponseSchema, { method: "POST", path: `${base}/bodies/delete`, body });
      }
    },
  };
}

interface SnapshotLimits {
  readonly uploadMs: number;
  readonly downloadMs: number;
}

type Blobs = Omit<Transport, keyof Ops | "pairing" | "as" | "lookupGroups">;

function blobOps(client: Client, base: string, limits: SnapshotLimits): Blobs {
  const bodyPath = (opId: string, part: BodyPart): string => `${base}/bodies/${encodeURIComponent(opId)}/${part}`;
  const snapshotPath = (id: string): string => `${base}/snapshots/${encodeURIComponent(id)}`;
  return {
    putBody: (opId, part, bytes) => client.ok({ method: "PUT", path: bodyPath(opId, part), body: bytes }),
    async getBody(opId, part) {
      const reply = await client.send({ method: "GET", path: bodyPath(opId, part), maxBytes: MAX_BODY_BYTES });
      if (reply.status === 200) return { kind: "ok", bytes: reply.bytes };
      if (reply.status === 404) return { kind: "missing" };
      if (reply.status === 410) return { kind: "gone" };
      throw client.fail(reply);
    },
    putSnapshot: (id, bytes) =>
      client.ok({ method: "PUT", path: snapshotPath(id), body: bytes, timeoutMs: limits.uploadMs }),
    async latestSnapshots() {
      const path = `${base}/snapshots/latest`;
      const { snapshots } = await client.json(LatestSnapshotsResponseSchema, { method: "GET", path });
      // One entry that is not a manifest must not hide the other.
      return snapshots.flatMap((listing) => {
        const manifest = SnapshotManifestSchema.safeParse(listing.manifest);
        return manifest.success ? [{ ...listing, manifest: manifest.data }] : [];
      });
    },
    async getSnapshot(id) {
      const input = { method: "GET", path: snapshotPath(id), timeoutMs: limits.downloadMs } as const;
      const reply = await client.send({ ...input, maxBytes: MAX_SNAPSHOT_BYTES });
      if (reply.status !== 200) throw client.fail(reply);
      return reply.bytes;
    },
  };
}

export function createHttpTransport(options: HttpTransportOptions): Transport {
  const connection = {
    origin: originOf(options.baseUrl),
    fetch: options.fetch ?? globalThis.fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    nowMs: options.nowMs,
  };
  const signing = { ...options, ...connection };
  const client = createClient(signing);
  const base = `/v1/groups/${encodeURIComponent(options.syncGroupId)}`;
  const limits = {
    uploadMs: options.uploadTimeoutMs ?? UPLOAD_TIMEOUT_MS,
    downloadMs: options.downloadTimeoutMs ?? DOWNLOAD_TIMEOUT_MS,
  };
  const pairing = createHttpPairing(connection);
  return {
    ...headerOps(client, base),
    ...blobOps(client, base, limits),
    pairing,
    as: (signer) => createHttpTransport(signedBy(options, signer)),
    lookupGroups: (signer) => lookupGroups(signing, signer),
  };
}
