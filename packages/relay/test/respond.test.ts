/* `send` when the client is already gone: the case a real client cannot be timed to hit. */
import { open, writeFile } from "node:fs/promises";
import { createServer, request, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { send } from "../src/http/respond.ts";
import { tempDir } from "./helpers/test-relay.ts";

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => void servers.splice(0).forEach((server) => server.close()));

/** A response whose client has disconnected and been noticed. */
async function closedResponse(): Promise<ServerResponse> {
  const closed = new Promise<ServerResponse>((resolve) => {
    const server = createServer((req, res) => {
      res.once("close", () => resolve(res));
      req.socket.destroy();
    });
    servers.push(server);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      request({ host: "127.0.0.1", port, agent: false }).on("error", () => undefined).end();
    });
  });
  return closed;
}

describe("sending a file to a client that already left", () => {
  it("is not an error, and closes the file", async () => {
    const path = join(await tempDir(), "body");
    await writeFile(path, "made-up ciphertext");
    const res = await closedResponse();
    const file = await open(path, "r");
    await send(res, { status: 200, file, size: 18 });
    await vi.waitFor(() => expect(file.fd).toBe(-1));
  });
});
