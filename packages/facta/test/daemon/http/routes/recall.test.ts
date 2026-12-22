import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Logger } from "../../../../src/daemon/log.ts";
import { connectDaemon, type DaemonClient } from "../../../../src/ipc/client.ts";
import { bearer, httpCall } from "../../../helpers/http-client.ts";
import { startTestDaemon, type TestDaemon } from "../../../helpers/test-daemon.ts";

const ORIGIN = '[remote "origin"]\n\turl = git@github.com:acme/widgets.git\n';

describe("POST /recall", () => {
  const daemons: TestDaemon[] = [];
  const clients: DaemonClient[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await Promise.all(daemons.splice(0).map((d) => d.stop()));
  });

  async function start(log?: Logger): Promise<TestDaemon & { port: number }> {
    const daemon = await startTestDaemon(log === undefined ? {} : { log });
    daemons.push(daemon);
    if (daemon.httpPort === null) throw new Error("no http port");
    return { ...daemon, port: daemon.httpPort };
  }

  /** A made-up repository checkout inside the daemon's temp home, which stop() removes. */
  async function repoIn(daemon: TestDaemon): Promise<string> {
    const root = join(daemon.home, "checkout");
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git", "config"), ORIGIN);
    return root;
  }

  async function connect(daemon: TestDaemon): Promise<DaemonClient> {
    const client = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    clients.push(client);
    return client;
  }

  const recall = (daemon: { port: number; token: string }, body: unknown) =>
    httpCall({ port: daemon.port, method: "POST", path: "/recall", headers: bearer(daemon.token), body });

  it("returns the memory remembered over the socket, with its repository scope", async () => {
    const daemon = await start();
    const root = await repoIn(daemon);
    const client = await connect(daemon);
    const remembered = await client.call("memory.remember", { ctx: { agent: "cli", cwd: root }, text: "Use pnpm in this repo" });
    const res = await recall(daemon, { query: "pnpm", cwd: root });
    expect(res.status).toBe(200);
    const { memories } = res.json as { memories: Array<{ id: string; scope: string }> };
    expect(memories.map((m) => [m.id, m.scope])).toContainEqual([remembered.id, "repo:acme/widgets"]);
  });

  it("refuses scope repo from a directory that is not a repository with 409 refused", async () => {
    const daemon = await start();
    const res = await recall(daemon, { query: "pnpm", cwd: daemon.home, scope: "repo" });
    expect(res).toMatchObject({ status: 409, json: { error: { code: "refused" } } });
  });

  it("rejects an invalid body with 400 and an unknown field", async () => {
    const daemon = await start();
    expect((await recall(daemon, { query: "" })).status).toBe(400);
    expect((await recall(daemon, { query: "x", extra: 1 })).status).toBe(400);
  });

  it("requires the token", async () => {
    const daemon = await start();
    const res = await httpCall({ port: daemon.port, method: "POST", path: "/recall", body: { query: "pnpm" } });
    expect(res.status).toBe(401);
  });

  it("never puts the query in a response error or a log line", async () => {
    const lines: string[] = [];
    const record = (msg: string, fields?: unknown): void => void lines.push(JSON.stringify({ msg, fields }));
    const capture: Logger = { debug: record, info: record, warn: record, error: record, child: () => capture };
    const daemon = await start(capture);
    const query = "zebra-marmalade-query";
    const refused = await recall(daemon, { query, cwd: daemon.home, scope: "repo" });
    const ok = await recall(daemon, { query, cwd: daemon.home });
    const invalid = await recall(daemon, { query, limit: 99 });
    expect([refused.status, ok.status, invalid.status]).toEqual([409, 200, 400]);
    expect(refused.text + invalid.text).not.toContain(query);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(query);
  });
});
