import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientProof, newNonce, serverProof } from "../../src/ipc/auth.ts";
import { createFrameDecoder, encodeFrame } from "../../src/ipc/framing.ts";
import { errorResponse, JsonRpcCode, resultResponse } from "../../src/ipc/jsonrpc.ts";

export const TOKEN = newNonce(); // any 43-char string will do; generated, never a real token

export interface Received {
  id: number | string;
  method: string;
  params: Record<string, unknown>;
}

export type Reply = (request: Received, socket: Socket, state: { serverNonce: string }) => void;

export interface FakeOptions { wrongProof?: boolean; mismatch?: boolean; silentHello?: boolean; badHello?: boolean; closeOnHello?: boolean; onMethod?: Reply; token?: string; socketPath?: string; daemonVersion?: string; helloDelayMs?: number }

/** A scripted daemon: answers hello (optionally with a wrong proof), authenticate, then `onMethod`. */
export class FakeDaemon {
  readonly received: Received[] = [];
  private server: Server | undefined;
  private dir = "";
  socketPath = "";
  readonly token: string;
  private readonly options: FakeOptions;

  constructor(options: FakeOptions = {}) {
    this.options = options;
    this.token = options.token ?? TOKEN;
  }

  async start(): Promise<void> {
    this.dir = await mkdtemp(join(tmpdir(), "f-"));
    // Windows has no Unix sockets: a private pipe name per fake daemon.
    this.socketPath =
      this.options.socketPath ??
      (process.platform === "win32" ? `\\\\.\\pipe\\facta-test-${newNonce().slice(0, 12)}` : join(this.dir, "s.sock"));
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve) => this.server?.listen(this.socketPath, resolve));
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(this.dir, { recursive: true, force: true });
  }

  private accept(socket: Socket): void {
    const decoder = createFrameDecoder();
    const state = { serverNonce: newNonce() };
    socket.on("error", () => undefined);
    socket.on("data", (data) => {
      for (const line of decoder.push(typeof data === "string" ? Buffer.from(data) : data)) {
        const request = JSON.parse(line) as Received;
        this.received.push(request);
        const delay = request.method === "hello" ? this.options.helloDelayMs : undefined;
        if (delay === undefined) this.reply(request, socket, state);
        else setTimeout(() => this.reply(request, socket, state), delay); // a busy daemon
      }
    });
  }

  private reply(request: Received, socket: Socket, state: { serverNonce: string }): void {
    if (request.method === "hello") {
      if (this.options.silentHello) return; // accepts the connection, never answers
      if (this.options.closeOnHello) {
        // Only once `hello` has arrived: closing with it unread can surface as ECONNRESET or EPIPE.
        socket.end();
        return;
      }
      if (this.options.badHello) {
        socket.write(encodeFrame(resultResponse(request.id, { unexpected: true })));
        return;
      }
      if (this.options.mismatch) {
        socket.write(encodeFrame(errorResponse(request.id, JsonRpcCode.protocolMismatch, "Run `facta upgrade`.", { daemonProtocolVersion: "2.0" })));
        return;
      }
      const clientNonce = request.params.clientNonce as string;
      const proofToken = this.options.wrongProof ? newNonce() : this.token;
      socket.write(
        encodeFrame(
          resultResponse(request.id, {
            protocolVersion: "1.0",
            daemonVersion: this.options.daemonVersion ?? "0.1.0",
            serverNonce: state.serverNonce,
            serverProof: serverProof(proofToken, clientNonce, state.serverNonce),
          }),
        ),
      );
      return;
    }
    if (request.method === "authenticate") {
      const helloNonce = this.received.findLast((r) => r.method === "hello")?.params.clientNonce as string;
      const expected = clientProof(this.token, helloNonce, state.serverNonce);
      const ok = request.params.clientProof === expected;
      socket.write(encodeFrame(ok ? resultResponse(request.id, { ok: true }) : errorResponse(request.id, JsonRpcCode.unauthenticated, "bad proof")));
      return;
    }
    this.options.onMethod?.(request, socket, state);
  }
}
