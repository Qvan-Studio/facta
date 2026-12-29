import { AUTH_HEADERS } from "@qvan-studio/facta-protocol";
import { describe, expect, it } from "vitest";
import { signedRequest } from "../../../src/adapters/transport-http/request.ts";
import { createHttpTransport } from "../../../src/adapters/transport-http/transport-http.ts";
import { makeWorld } from "../../contract/transport-world.ts";

/* The relay's create token: on the request that creates a group, and on no other. */

const HEADER = "facta-create-token";
const token = ["test", "create-token"].join("-");
const world = makeWorld();

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
}

/** Records every request and answers each with `status`, which is enough to see what was sent. */
function recording(sent: Sent[], status = 500): typeof fetch {
  return async (url, init) => {
    sent.push({ url: String(url), headers: init?.headers as Record<string, string> });
    return new Response(status === 201 ? JSON.stringify({ syncGroupId: world.syncGroupId }) : "{}", { status });
  };
}

const options = (fetchImpl: typeof fetch) => ({
  deviceId: world.device.publicKey,
  sign: world.device.sign,
  nowMs: () => Date.UTC(2026, 0, 1),
  nonce: () => "AAAAAAAAAAAAAAAAAAAAAA",
  fetch: fetchImpl,
});

const transportWith = (fetchImpl: typeof fetch) =>
  createHttpTransport({ baseUrl: "https://relay.example.com", syncGroupId: world.syncGroupId, ...options(fetchImpl) });

describe("the create token over HTTP", () => {
  it("goes with createGroup and with nothing sent after it", async () => {
    const sent: Sent[] = [];
    const transport = transportWith(recording(sent, 201));
    await transport.createGroup(world.request, token);
    const id = "0194f7c2-0000-7000-8000-000000000001";
    const others = [
      () => transport.pushHeaders([]),
      () => transport.pullHeaders({}, 1),
      () => transport.putBody(id, "content", new Uint8Array(1)),
      () => transport.getBody(id, "content"),
      () => transport.deleteBodies([id]),
      () => transport.putSnapshot(id, new Uint8Array(1)),
      () => transport.latestSnapshots(),
      () => transport.getSnapshot(id),
      () => transport.lookupGroups(world.device),
    ];
    for (const call of others) await call().catch(() => undefined);
    expect(sent.length).toBeGreaterThan(others.length);
    expect(sent[0]).toMatchObject({ url: "https://relay.example.com/v1/groups", headers: { [HEADER]: token } });
    for (const request of sent.slice(1)) expect(JSON.stringify(request)).not.toContain(token);
  });

  it("is not there without one", async () => {
    const sent: Sent[] = [];
    await transportWith(recording(sent, 201)).createGroup(world.request);
    expect(sent[0]?.headers).not.toHaveProperty(HEADER);
  });

  it("cannot replace a signed header", async () => {
    const sent: Sent[] = [];
    const request = { ...options(recording(sent)), origin: "https://relay.example.com", timeoutMs: 1_000 };
    const forged = Object.fromEntries(Object.values(AUTH_HEADERS).map((name) => [name, "forged"]));
    await signedRequest(request, { method: "POST", path: "/v1/groups", maxBytes: 1_000, headers: { ...forged, extra: "kept" } });
    expect(sent[0]?.headers["extra"]).toBe("kept");
    for (const name of Object.values(AUTH_HEADERS)) expect(sent[0]?.headers[name]).not.toBe("forged");
  });
});
