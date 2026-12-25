import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOp, commitOps } from "../../src/app/index.ts";
import type { MemoryScope } from "../../src/core/op/types.ts";
import { connectDaemon } from "../../src/ipc/client.ts";
import type { ViewerAssets } from "../../src/viewer/assets.ts";
import { httpCall, type HttpResult } from "../helpers/http-client.ts";
import { startTestDaemon, type TestDaemon } from "../helpers/test-daemon.ts";
import type { FakeClock } from "../support/fake-clock.ts";

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/viewer/web");

/** The real static files and a stand-in script: tests run from source, where nothing is built. */
export async function testAssets(): Promise<ViewerAssets> {
  return new Map([
    ["index.html", { body: await readFile(resolve(WEB, "index.html")), type: "text/html; charset=utf-8" }],
    ["app.css", { body: await readFile(resolve(WEB, "app.css")), type: "text/css; charset=utf-8" }],
    ["main.js", { body: Buffer.from("export {};\n"), type: "text/javascript; charset=utf-8" }],
    ["views/memory.js", { body: Buffer.from("export {};\n"), type: "text/javascript; charset=utf-8" }],
  ]);
}

export interface Session {
  readonly cookie: string;
  readonly csrf: string;
}

export interface ViewerHarness extends TestDaemon {
  readonly port: number;
  readonly origin: string;
  readonly clock: FakeClock;
  launch(): Promise<{ url: string; code: string; expiresAt: string }>;
  exchange(code: string, headers?: Record<string, string>): Promise<HttpResult>;
  login(): Promise<Session>;
  get(path: string, session: Session | null, headers?: Record<string, string>): Promise<HttpResult>;
  /** A POST as the page sends it; `headers` replaces or, with "", removes one. */
  post(path: string, session: Session, body?: unknown, headers?: Record<string, string>): Promise<HttpResult>;
  remember(text: string, scope?: MemoryScope): Promise<string>;
}

const without = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([, value]) => value !== ""));

export async function startViewer(): Promise<ViewerHarness> {
  const daemon = await startTestDaemon({ viewerAssets: await testAssets() });
  const port = daemon.httpPort ?? 0;
  const origin = `http://127.0.0.1:${port}`;

  const launch = async () => {
    const client = await connectDaemon({ socketPath: daemon.socketPath, token: daemon.token });
    try {
      const result = await client.call("viewer.launchCode", {});
      return { ...result, code: result.url.split("#code=")[1] ?? "" };
    } finally {
      client.close();
    }
  };
  const exchange: ViewerHarness["exchange"] = (code, headers = {}) =>
    httpCall({ port, method: "POST", path: "/viewer/session", body: { code }, headers: without({ origin, ...headers }) });
  const login = async (): Promise<Session> => {
    const res = await exchange((await launch()).code);
    const cookie = (res.headers["set-cookie"]?.[0] ?? "").split(";")[0] ?? "";
    return { cookie, csrf: (res.json as { csrfToken: string }).csrfToken };
  };

  return {
    ...daemon,
    port,
    origin,
    clock: daemon.deps.clock as FakeClock,
    launch,
    exchange,
    login,
    get: (path, session, headers = {}) =>
      httpCall({ port, path, headers: without({ ...(session === null ? {} : { cookie: session.cookie }), ...headers }) }),
    post: (path, session, body = {}, headers = {}) =>
      httpCall({
        port,
        method: "POST",
        path,
        body,
        headers: without({ origin, cookie: session.cookie, "x-facta-csrf": session.csrf, ...headers }),
      }),
    async remember(text, scope = "global") {
      const content = { text, scope, kind: "fact" as const, tags: [], origin: { agent: "claude-code", sessionId: "s-1" } };
      const op = buildOp(daemon.deps, { type: "remember/v1", createdAt: daemon.deps.clock.wallMs(), source: "agent" }, content);
      await commitOps(daemon.deps.store, [op]);
      return op.opId;
    },
  };
}
