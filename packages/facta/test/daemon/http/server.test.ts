import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { connectDaemon } from "../../../src/ipc/client.ts";
import { FACTA_VERSION } from "../../../src/ipc/version.ts";
import { bearer, httpCall } from "../../helpers/http-client.ts";
import { startTestDaemon, type TestDaemon } from "../../helpers/test-daemon.ts";

const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
};

describe("the HTTP listener", () => {
  const daemons: TestDaemon[] = [];
  const blockers: Server[] = [];
  afterEach(async () => {
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
    await Promise.all(blockers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function start(options: Parameters<typeof startTestDaemon>[0] = {}): Promise<TestDaemon & { port: number }> {
    const daemon = await startTestDaemon(options);
    daemons.push(daemon);
    if (daemon.httpPort === null) throw new Error("no http port");
    return { ...daemon, port: daemon.httpPort };
  }

  it("writes the real httpPort to daemon.json and reports it in daemon.status", async () => {
    const daemon = await start();
    const info = JSON.parse(await readFile(daemon.paths.daemonInfo, "utf8")) as { httpPort: number };
    expect(info.httpPort).toBe(daemon.port);
    expect(daemon.port).toBeGreaterThan(0);
    const client = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    try {
      expect((await client.call("daemon.status", {})).httpPort).toBe(daemon.port);
    } finally {
      client.close();
    }
  });

  it("answers on 127.0.0.1 and not on the IPv6 loopback", async () => {
    const daemon = await start();
    const ok = await httpCall({ port: daemon.port, headers: bearer(daemon.token) });
    expect(ok.status).toBe(200);
    const probe = createServer();
    blockers.push(probe);
    // Bound to ::1 the same port would be free if the daemon were not listening there.
    await new Promise<void>((resolve, reject) => {
      probe.once("error", (error: NodeJS.ErrnoException) => (error.code === "EADDRNOTAVAIL" ? resolve() : reject(error)));
      probe.listen(daemon.port, "::1", () => resolve());
    });
  });

  it("answers OPTIONS with 405 and never sends an Access-Control header", async () => {
    const daemon = await start();
    const res = await httpCall({ port: daemon.port, method: "OPTIONS", headers: { origin: `http://127.0.0.1:${daemon.port}` } });
    expect(res.status).toBe(405);
    expect(Object.keys(res.headers).filter((h) => h.startsWith("access-control-"))).toEqual([]);
  });

  it("rejects a foreign Origin, a wrong Host and a missing token", async () => {
    const daemon = await start();
    const { port, token } = daemon;
    const origin = await httpCall({ port, headers: { ...bearer(token), origin: "https://evil.example" } });
    expect(origin).toMatchObject({ status: 403, json: { error: { code: "bad_origin" } } });
    const host = await httpCall({ port, headers: { ...bearer(token), host: "evil.example" } });
    expect(host).toMatchObject({ status: 403, json: { error: { code: "bad_host" } } });
    const noHost = await httpCall({ port, headers: bearer(token), omitHost: true });
    expect(noHost).toMatchObject({ status: 403, json: { error: { code: "bad_host" } } });
    const anon = await httpCall({ port });
    expect(anon).toMatchObject({ status: 401, json: { error: { code: "unauthorized" } } });
  });

  it("sends the security headers on success and on every kind of failure", async () => {
    const daemon = await start();
    const { port, token } = daemon;
    const responses = [
      await httpCall({ port, headers: bearer(token) }),
      await httpCall({ port }),
      await httpCall({ port, path: "/nope", headers: bearer(token) }),
      await httpCall({ port, method: "OPTIONS" }),
      await httpCall({ port, headers: { host: "evil.example" } }),
    ];
    for (const res of responses) expect(res.headers).toMatchObject(SECURITY_HEADERS);
    expect(responses[0]?.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it("serves GET /health with the versions and the embed backlog", async () => {
    const daemon = await start();
    const res = await httpCall({ port: daemon.port, headers: bearer(daemon.token) });
    expect(res).toMatchObject({
      status: 200,
      json: { ok: true, protocolVersion: "1.0", daemonVersion: FACTA_VERSION, embedBacklog: expect.any(Number) as number },
    });
  });

  it("fails startup naming the port when the configured port is busy", async () => {
    const blocker = createServer();
    blockers.push(blocker);
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const busy = (blocker.address() as { port: number }).port;
    await expect(startTestDaemon({ config: { daemon: { httpPort: busy } } })).rejects.toThrow(String(busy));
  });

  it("lets an in-flight request finish on stop() and refuses new ones", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let entered: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    const daemon = await start({
      services: {
        recall: async () => {
          entered();
          await gate;
          return { memories: [], warnings: [] };
        },
      },
    });
    const slow = httpCall({ port: daemon.port, method: "POST", path: "/recall", headers: bearer(daemon.token), body: { query: "pnpm" } });
    await reached;
    const stopping = daemon.daemon.stop("test");
    const refused = await httpCall({ port: daemon.port, headers: bearer(daemon.token) }).then(
      (res) => res.status,
      () => "connection refused",
    );
    expect([503, "connection refused"]).toContain(refused);
    release();
    expect(await slow).toMatchObject({ status: 200, json: { memories: [] } });
    await stopping;
  });
});
