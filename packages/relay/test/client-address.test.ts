/* The key the per-address limits count by. */
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { clientAddress } from "../src/http/rate-limit.ts";

const request = (remoteAddress: string | undefined, forwarded?: string): IncomingMessage =>
  ({ headers: forwarded === undefined ? {} : { "x-forwarded-for": forwarded }, socket: { remoteAddress } }) as unknown as IncomingMessage;

const behindProxy = (forwarded: string, socket = "198.51.100.9"): string => clientAddress(request(socket, forwarded), true);

describe("the client's address behind a trusted proxy", () => {
  it("is the last x-forwarded-for entry: the earlier ones are the client's to write", () => {
    expect(behindProxy("192.0.2.1, 192.0.2.2")).toBe("192.0.2.2");
    expect(behindProxy("made-up,192.0.2.2 ")).toBe("192.0.2.2");
  });

  it.each([
    ["an empty header", ""],
    ["text", "made-up"],
    ["text after an address", "192.0.2.1, made-up"],
    ["a trailing comma", "192.0.2.1,"],
    ["a zone id", "2001:db8::1%en0"],
    ["a zone id of any length", `fe80::1%${"a".repeat(8_000)}`],
  ])("is the socket address for %s", (_name, forwarded) => {
    expect(behindProxy(forwarded)).toBe("198.51.100.9");
  });

  it("ignores the header without --trust-proxy", () => {
    expect(clientAddress(request("198.51.100.9", "192.0.2.1"), false)).toBe("198.51.100.9");
  });
});

describe("the key of an address", () => {
  it.each(["::ffff:192.0.2.1", "::FFFF:c000:201", "0:0:0:0:0:ffff:192.0.2.1"])("unwraps %s to IPv4", (mapped) => {
    expect(behindProxy(mapped)).toBe("192.0.2.1");
    expect(clientAddress(request(mapped), false)).toBe("192.0.2.1");
  });

  it.each([
    ["2001:db8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:db8:1:3::1", "2001:db8:1:3::/64"],
    ["::1", "0:0:0:0::/64"],
    ["64:ff9b::192.0.2.1", "64:ff9b:0:0::/64"],
  ])("counts %s by its /64", (address, key) => {
    expect(behindProxy(address)).toBe(key);
    expect(clientAddress(request(address), false)).toBe(key);
  });

  it("drops the zone a link-local socket address carries", () => {
    expect(clientAddress(request("fe80::1%en0"), false)).toBe("fe80:0:0:0::/64");
  });

  it("is empty when the socket has no address left", () => {
    expect(clientAddress(request(undefined), false)).toBe("");
  });
});
