import { describe, expect, it } from "vitest";
import { createHttpTransport } from "../../../src/adapters/transport-http/transport-http.ts";
import { makeKey } from "../../contract/transport-world.ts";

/* What `lookupGroups` makes of answers no honest relay gives. */

const transportAnswering = (body: string, status = 200, headers: Record<string, string> = {}) =>
  createHttpTransport({
    baseUrl: "https://relay.example.com",
    syncGroupId: "A".repeat(22),
    deviceId: makeKey().publicKey,
    sign: makeKey().sign,
    nowMs: () => Date.UTC(2026, 0, 1),
    nonce: () => "B".repeat(22),
    fetch: async () => new Response(body, { status, headers }),
  });

const lookup = (body: string, status?: number, headers?: Record<string, string>) =>
  transportAnswering(body, status, headers).lookupGroups(makeKey());

describe("HTTP recovery lookup", () => {
  it.each([
    ["not JSON", "<html>"],
    ["another shape", JSON.stringify({ groups: [] })],
    ["ids that are none", JSON.stringify({ syncGroupIds: ["../x"] })],
    ["too many ids", JSON.stringify({ syncGroupIds: Array.from({ length: 101 }, () => "A".repeat(22)) })],
  ])("refuses %s as bad-response", async (_name, body) => {
    await expect(lookup(body)).rejects.toMatchObject({ kind: "bad-response" });
  });

  it("takes a 401 as no group", async () => {
    expect(await lookup("{}", 401, { date: new Date(Date.UTC(2026, 0, 1)).toUTCString() })).toEqual([]);
  });

  it("throws the 401 of a clock that is off", async () => {
    const off = { date: new Date(Date.UTC(2026, 0, 2)).toUTCString() };
    await expect(lookup("{}", 401, off)).rejects.toMatchObject({ kind: "unauthorized", clockOff: true });
  });

  it("throws every other refusal", async () => {
    await expect(lookup("{}", 500)).rejects.toMatchObject({ kind: "server" });
  });
});
