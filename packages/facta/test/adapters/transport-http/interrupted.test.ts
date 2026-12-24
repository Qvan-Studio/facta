import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpTransport, type HttpTransportOptions } from "../../../src/adapters/transport-http/transport-http.ts";
import { TransportError } from "../../../src/core/ports/index.ts";
import { makeWorld } from "../../contract/transport-world.ts";
import { cutsAnswer, cutsUpload, silent, stalls, trickles, useFaultyServers } from "../../support/faulty-server.ts";

const ID = "0194f7c2-0000-7000-8000-000000000001";
const world = makeWorld();
/** Large enough that a socket cannot take it all at once. */
const UPLOAD = new Uint8Array(8 * 1024 * 1024);

const transport = (baseUrl: string, extra: Partial<HttpTransportOptions> = {}) =>
  createHttpTransport({
    baseUrl,
    syncGroupId: world.syncGroupId,
    deviceId: world.device.publicKey,
    sign: world.device.sign,
    nowMs: () => Date.UTC(2026, 0, 1),
    nonce: () => "AAAAAAAAAAAAAAAAAAAAAA",
    ...extra,
  });

async function failure(promise: Promise<unknown>): Promise<[string, string | undefined]> {
  const error = await promise.then(
    () => new Error("did not throw"),
    (e: unknown) => e,
  );
  if (!(error instanceof TransportError)) throw error;
  return [error.kind, error.interrupted];
}

describe("a transfer that did not finish", () => {
  const serve = useFaultyServers();
  const limits = { uploadTimeoutMs: 200, downloadTimeoutMs: 200 };

  it.each([
    ["stalls", stalls, "timed-out"],
    ["trickles", trickles, "timed-out"],
    ["cuts the answer", cutsAnswer, "cut-off"],
  ])("says so for a download from a relay that %s", async (_name, handler, how) => {
    const { url } = await serve(handler);
    expect(await failure(transport(url, limits).getSnapshot(ID))).toEqual(["offline", how]);
  });

  it.each([
    ["never answers", silent, "timed-out"],
    ["drops the connection", cutsUpload, "cut-off"],
  ])("says so for an upload to a relay that %s", async (_name, handler, how) => {
    const { url } = await serve(handler);
    expect(await failure(transport(url, limits).putSnapshot(ID, UPLOAD))).toEqual(["offline", how]);
  });

  it("counts the relay's 408 as a transfer that ran out of time", async () => {
    const { url } = await serve((_req, res) => void res.writeHead(408).end());
    expect(await failure(transport(url).getSnapshot(ID))).toEqual(["offline", "timed-out"]);
  });

  it("says nothing of the kind about a relay that cannot be reached", async () => {
    const down: typeof fetch = () => Promise.reject(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));
    const unreachable = transport("https://relay.example.com", { fetch: down });
    expect(await failure(unreachable.getSnapshot(ID))).toEqual(["offline", undefined]);
    expect(await failure(unreachable.putSnapshot(ID, new Uint8Array(1)))).toEqual(["offline", undefined]);
  });
});

describe("the time a snapshot transfer is given", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is the relay's 60 seconds for an upload, and longer for a download", async () => {
    const asked = vi.spyOn(AbortSignal, "timeout");
    const ok: typeof fetch = async () => new Response("", { status: 200 });
    const relay = transport("https://relay.example.com", { fetch: ok });
    await relay.putSnapshot(ID, new Uint8Array(1));
    await relay.getSnapshot(ID);
    expect(asked.mock.calls).toEqual([[60_000], [300_000]]);
  });
});
