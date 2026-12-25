import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createGroup, startTestRelay } from "./helpers/test-relay.ts";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "../src/healthcheck.ts");

/** The exit code of the healthcheck script, run by Node as the image runs it. */
function healthcheck(port: number): Promise<number | null> {
  const env = { ...process.env, FACTA_RELAY_PORT: String(port) };
  const child = spawn(process.execPath, [SCRIPT], { env, stdio: "ignore" });
  return new Promise((done) => child.once("close", done));
}

describe("GET /healthz", () => {
  it("says only that the relay is up and which wire protocol it speaks, without auth", async () => {
    const relay = await startTestRelay();
    await createGroup(relay);
    const reply = await relay.raw({ method: "GET", path: "/healthz" });
    expect(reply.status).toBe(200);
    expect(reply.json()).toEqual({ ok: true, protocolVersion: 1 });
    expect(reply.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("is not rate-limited", async () => {
    const relay = await startTestRelay({ requestsPerMinute: 1 });
    for (let i = 0; i < 150; i++) expect((await relay.raw({ method: "GET", path: "/healthz" })).status).toBe(200);
  });
});

describe("healthcheck script", { timeout: 30_000 }, () => {
  it("exits 0 while the relay answers and 1 when it does not", async () => {
    const relay = await startTestRelay();
    expect(await healthcheck(relay.relay.port)).toBe(0);
    await relay.relay.close();
    expect(await healthcheck(relay.relay.port)).toBe(1);
  });
});
