import { connect, type Socket } from "node:net";
import { clientProof, newNonce } from "../../src/ipc/auth.ts";
import { createFrameDecoder, encodeFrame } from "../../src/ipc/framing.ts";
import type { JsonRpcResponse } from "../../src/ipc/jsonrpc.ts";

const WAIT_MS = 3000;

/**
 * A bare socket for protocol tests that must send things the real client never would (no hello,
 * a bad proof, oversize frames). Every response and the close are recorded.
 */
export class RawConnection {
  readonly responses: JsonRpcResponse[] = [];
  readonly closed: Promise<void>;
  bytesReceived = 0;
  readonly socket: Socket;
  private waiters: Array<() => void> = [];

  private constructor(socket: Socket) {
    this.socket = socket;
    const decoder = createFrameDecoder(16 * 1024 * 1024);
    socket.on("data", (data) => {
      const chunk = typeof data === "string" ? Buffer.from(data) : data;
      this.bytesReceived += chunk.length;
      for (const line of decoder.push(chunk)) this.responses.push(JSON.parse(line) as JsonRpcResponse);
      this.wake();
    });
    socket.on("error", () => undefined);
    this.closed = new Promise((resolve) =>
      socket.on("close", () => {
        resolve();
        this.wake();
      }),
    );
  }

  static open(socketPath: string): Promise<RawConnection> {
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.removeListener("error", reject);
        resolve(new RawConnection(socket));
      });
    });
  }

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) waiter();
  }

  send(message: unknown): void {
    this.socket.write(encodeFrame(message));
  }

  sendText(text: string): void {
    this.socket.write(text);
  }

  /** Resolves with the response that has `id`, whether it arrived before or after the call. */
  async response(id: number | string): Promise<JsonRpcResponse> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const found = this.responses.find((r) => r.id === id);
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error(`no response with id ${String(id)}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 50);
      });
    }
  }

  async waitClosed(): Promise<void> {
    await Promise.race([
      this.closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error("connection was not closed")), WAIT_MS)),
    ]);
  }

  /** A valid hello + authenticate, ids 1 and 2. */
  async handshake(token: string): Promise<void> {
    const clientNonce = newNonce();
    this.send({
      jsonrpc: "2.0",
      id: 1,
      method: "hello",
      params: { protocolVersion: "1.0", client: { name: "raw", version: "0.0.0" }, clientNonce },
    });
    const hello = await this.response(1);
    if (!("result" in hello)) throw new Error("hello failed");
    const { serverNonce } = hello.result as { serverNonce: string };
    this.send({ jsonrpc: "2.0", id: 2, method: "authenticate", params: { clientProof: clientProof(token, clientNonce, serverNonce) } });
    const auth = await this.response(2);
    if (!("result" in auth)) throw new Error("authenticate failed");
  }

  destroy(): void {
    this.socket.destroy();
  }
}
