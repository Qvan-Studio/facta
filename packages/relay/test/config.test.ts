import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRelayConfig } from "../src/config.ts";

const token = ["test", "create-token"].join("-");

describe("parseRelayConfig", () => {
  it("has the documented defaults", () => {
    expect(parseRelayConfig([], {})).toEqual({
      host: "127.0.0.1",
      port: 8710,
      dataDir: resolve("facta-relay-data"),
      maxGroupBytes: 1_073_741_824,
      requestsPerMinute: 600,
      maxGroups: 32,
      maxBodyBytes: 524_288,
      maxSnapshotBytes: 67_108_864,
      trustProxy: false,
      logLevel: "info",
    });
  });

  it("takes flags over env over the caller's defaults", () => {
    const env = { FACTA_RELAY_PORT: "9001", FACTA_RELAY_HOST: "::1", FACTA_RELAY_TRUST_PROXY: "true", FACTA_RELAY_CREATE_TOKEN: token };
    const config = parseRelayConfig(["--port", "0"], env, { dataDir: "/made-up/dir", port: 1, maxGroups: 5 });
    expect(config).toMatchObject({ port: 0, host: "::1", dataDir: resolve("/made-up/dir"), maxGroups: 5, trustProxy: true, createToken: token });
    expect(parseRelayConfig([], { FACTA_RELAY_DATA_DIR: "/made-up/env" }, { dataDir: "/made-up/dir" }).dataDir).toBe(resolve("/made-up/env"));
  });

  it("reads the snapshot cap from the environment", () => {
    expect(parseRelayConfig([], { FACTA_RELAY_MAX_SNAPSHOT_BYTES: "7" }).maxSnapshotBytes).toBe(7);
  });

  it("reads every flag", () => {
    const argv = [
      "--host", "127.0.0.2", "--port", "1", "--data-dir", "d", "--max-group-bytes", "2", "--requests-per-minute", "3",
      "--max-groups", "4", "--max-body-bytes", "5", "--max-snapshot-bytes", "6", "--trust-proxy", "--log-level", "warn",
    ];
    expect(parseRelayConfig(argv, {})).toEqual({
      host: "127.0.0.2", port: 1, dataDir: resolve("d"), maxGroupBytes: 2, requestsPerMinute: 3,
      maxGroups: 4, maxBodyBytes: 5, maxSnapshotBytes: 6, trustProxy: true, logLevel: "warn",
    });
  });

  it.each([
    [["--port", "65536"], {}, /port/],
    [["--port", "1e3"], {}, /port/],
    [["--max-groups", "0"], {}, /max-groups/],
    [["--max-body-bytes", "-1"], {}, /max-body-bytes|ambiguous/],
    [["--log-level", "loud"], {}, /log-level/],
    [[], { FACTA_RELAY_MAX_SNAPSHOT_BYTES: "0" }, /max-snapshot-bytes/],
    [["--create-token", "x"], {}, /create-token/],
    [["extra"], {}, /extra/],
    [[], { FACTA_RELAY_TRUST_PROXY: "maybe" }, /trust-proxy/],
    [[], { FACTA_RELAY_CREATE_TOKEN: "" }, /FACTA_RELAY_CREATE_TOKEN/],
    [["--host", ""], {}, /host/],
  ])("refuses %j %j", (argv, env, message) => {
    expect(() => parseRelayConfig(argv, env)).toThrow(message);
  });
});
