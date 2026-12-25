/* A relay on port 0 in a temporary data directory, with a fake clock and captured logs. */
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { OpHeader } from "@qvan-studio/facta-protocol";
import { afterEach, expect } from "vitest";
import { parseRelayConfig, type RelayConfig } from "../../src/config.ts";
import { startRelay, type RelayDeps, type RunningRelay } from "../../src/server.ts";
import { groupId, makeGenesis, makeHeader, signRequest, testKey, type TestKey } from "./signer.ts";

export interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly bytes: Buffer;
  json(): unknown;
}

export interface RawRequest {
  readonly method: string;
  /** Sent on the wire exactly as written: node:http neither decodes nor normalises it. */
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array;
}

export interface TestRelay {
  readonly relay: RunningRelay;
  readonly dataDir: string;
  readonly logs: string[];
  now(): number;
  advance(ms: number): void;
  raw(input: RawRequest): Promise<Reply>;
  /** Signs `path` as written and sends it. A plain object body is sent as JSON. */
  send(key: TestKey, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<Reply>;
}

const running: TestRelay[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.relay.close()));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "facta-relay-test-"));
  dirs.push(dir);
  return dir;
}

export function rawRequest(port: number, input: RawRequest): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const body = input.body ?? new Uint8Array();
    const headers = { "content-length": String(body.length), ...input.headers };
    const req = httpRequest(
      { host: "127.0.0.1", port, method: input.method, path: input.path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          const json = (): unknown => JSON.parse(bytes.toString("utf8"));
          resolve({ status: res.statusCode ?? 0, headers: res.headers, bytes, json });
        });
      },
    );
    // A refused oversize upload may see the connection close while it is still writing.
    req.on("error", reject);
    req.end(body);
  });
}

export const encodeBody = (body: unknown): Uint8Array =>
  body === undefined ? new Uint8Array() : body instanceof Uint8Array ? body : Buffer.from(JSON.stringify(body));

export async function startTestRelay(
  overrides: Partial<RelayConfig> = {},
  dataDir?: string,
  deps: Pick<RelayDeps, "timeouts"> = {},
): Promise<TestRelay> {
  const dir = dataDir ?? (await tempDir());
  const config = { ...parseRelayConfig(["--port", "0", "--data-dir", dir], {}), ...overrides };
  const logs: string[] = [];
  let clock = 1_767_225_660_000;
  const relay = await startRelay(config, { ...deps, now: () => clock, log: (line) => logs.push(line) });
  const test: TestRelay = {
    relay,
    dataDir: dir,
    logs,
    now: () => clock,
    advance: (ms) => {
      clock += ms;
    },
    raw: (input) => rawRequest(relay.port, input),
    send(key, method, path, body, headers) {
      const bytes = encodeBody(body);
      const signed = signRequest(key, { method, path, body: bytes, timestamp: clock });
      return rawRequest(relay.port, { method, path, body: bytes, headers: { ...signed, ...headers } });
    },
  };
  running.push(test);
  return test;
}

export const errorCode = (reply: Reply): string => (reply.json() as { error: { code: string } }).error.code;

export interface TestGroup {
  readonly id: string;
  readonly recovery: TestKey;
  readonly device: TestKey;
  readonly path: string; // /v1/groups/<id>
  readonly headers: readonly OpHeader[]; // the two creation headers: ops 1 and 2
}

export function newGroupBody(fill: number, device: TestKey, recovery: TestKey) {
  const id = groupId(fill);
  const headers = [
    makeHeader({ group: id, n: 1, author: device, signer: recovery, trustType: "device-add", subject: device.publicKey }),
    makeHeader({ group: id, n: 2, author: device, trustType: "key-epoch" }),
  ];
  return { genesis: makeGenesis(id, recovery), headers };
}

export async function createGroup(relay: TestRelay, fill = 7): Promise<TestGroup> {
  const device = testKey("deviceA");
  const recovery = testKey("recovery");
  const body = newGroupBody(fill, device, recovery);
  const reply = await relay.send(device, "POST", "/v1/groups", body);
  expect(reply.status, reply.bytes.toString()).toBe(201);
  const id = body.genesis.syncGroupId;
  return { id, recovery, device, path: `/v1/groups/${id}`, headers: body.headers };
}

export const push = (relay: TestRelay, group: TestGroup, key: TestKey, headers: readonly OpHeader[]): Promise<Reply> =>
  relay.send(key, "POST", `${group.path}/headers`, { headers });

export const query = (relay: TestRelay, group: TestGroup, key: TestKey, since = {}, limit?: number): Promise<Reply> =>
  relay.send(key, "POST", `${group.path}/headers/query`, limit === undefined ? { since } : { since, limit });
