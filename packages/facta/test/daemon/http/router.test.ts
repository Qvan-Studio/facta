import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError } from "../../../src/app/errors.ts";
import { createRouter, type AuthStrategy, type RouteDef } from "../../../src/daemon/http/router.ts";
import type { Logger } from "../../../src/daemon/log.ts";
import { httpCall } from "../../helpers/http-client.ts";

const silent: Logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, child: () => silent };
const allow = (kind: AuthStrategy["kind"]): AuthStrategy => ({ kind, check: () => Promise.resolve(true) });

describe("createRouter", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function serve(routes: RouteDef[], auth: AuthStrategy[]): Promise<number> {
    const server = createServer(createRouter(routes, auth, silent, { protocolVersion: "1.0" }));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("captures :name segments as params", async () => {
    const port = await serve(
      [{ method: "GET", path: "/things/:id/parts/:part", auth: "public", handler: (req) => Promise.resolve({ status: 200, json: req.params }) }],
      [allow("public")],
    );
    const res = await httpCall({ port, path: "/things/a%20b/parts/7?x=1" });
    expect(res).toMatchObject({ status: 200, json: { id: "a b", part: "7" } });
  });

  it("returns 404 for an unknown path and 405 for a known path with another method", async () => {
    const port = await serve(
      [{ method: "GET", path: "/one", auth: "public", handler: () => Promise.resolve({ status: 200, json: {} }) }],
      [allow("public")],
    );
    expect((await httpCall({ port, path: "/nope" })).json).toMatchObject({ error: { code: "not_found" } });
    const wrong = await httpCall({ port, path: "/one", method: "DELETE" });
    expect(wrong).toMatchObject({ status: 405, json: { error: { code: "method_not_allowed" } } });
  });

  it("fails a session route closed with 401 when no session strategy is registered", async () => {
    const port = await serve(
      [{ method: "GET", path: "/s", auth: "session", handler: () => Promise.resolve({ status: 200, json: {} }) }],
      [allow("token")],
    );
    expect(await httpCall({ port, path: "/s" })).toMatchObject({ status: 401, json: { error: { code: "unauthorized" } } });
  });

  it("does not run the handler or read the body when auth fails", async () => {
    let ran = false;
    const port = await serve(
      [
        {
          method: "POST",
          path: "/p",
          auth: "token",
          body: z.object({}),
          handler: () => {
            ran = true;
            return Promise.resolve({ status: 200, json: {} });
          },
        },
      ],
      [{ kind: "token", check: () => Promise.resolve(false) }],
    );
    expect((await httpCall({ port, path: "/p", method: "POST", body: {} })).status).toBe(401);
    expect(ran).toBe(false);
  });

  it("maps a service error to its status and hides unknown errors behind a generic 500", async () => {
    class Boom extends Error {}
    class Gone extends AppError {
      readonly code = "not_found";
    }
    const port = await serve(
      [
        { method: "GET", path: "/gone", auth: "public", handler: () => Promise.reject(new Gone("No live memory")) },
        { method: "GET", path: "/boom", auth: "public", handler: () => Promise.reject(new Boom("private detail")) },
      ],
      [allow("public")],
    );
    expect(await httpCall({ port, path: "/gone" })).toMatchObject({ status: 404, json: { error: { code: "not_found" } } });
    const boom = await httpCall({ port, path: "/boom" });
    expect(boom).toMatchObject({ status: 500, json: { error: { code: "internal" } } });
    expect(boom.text).not.toContain("private detail");
  });
});
