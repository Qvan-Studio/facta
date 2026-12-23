import type { Socket } from "node:net";
import { clientProof, newNonce, proofsMatch, serverProof } from "../../ipc/auth.ts";
import { createFrameDecoder, encodeFrame, FrameTooLargeError, MAX_FRAME_BYTES, type FrameDecoder } from "../../ipc/framing.ts";
import { errorResponse, JsonRpcCode, parseRequestLine, resultResponse, type JsonRpcId } from "../../ipc/jsonrpc.ts";
import { AuthenticateParamsSchema, HelloParamsSchema, METHODS, type MethodName } from "../../ipc/methods.ts";
import { isCompatible } from "../../ipc/version.ts";
import { toRpcError } from "../errors.ts";
import { HANDSHAKE_TIMEOUT_MS, MAX_INFLIGHT_PER_CONNECTION } from "../limits.ts";
import type { Logger } from "../log.ts";
import type { MethodHandlers } from "./handlers.ts";

/*
 * One client connection: awaiting-hello -> awaiting-auth -> ready -> closing. One method per
 * transition. Nothing is written before `hello` arrives except in answer to a request. Every
 * request that was accepted is counted, so a stop can wait for them. A connection over the daemon's
 * limit is answered with an error at `hello`.
 */

const TOO_MANY_CONNECTIONS = "The Facta daemon has too many open connections. Close an agent session and try again.";

export interface ConnectionDeps {
  readonly token: string;
  readonly daemonVersion: string;
  readonly protocolVersion: string;
  readonly handlers: MethodHandlers;
  readonly log: Logger;
  /** The daemon had no room when it accepted this connection, so `hello` is refused. */
  readonly isFull: boolean;
  isShuttingDown(): boolean;
}

export interface Connection {
  /** Resolves when no accepted request is still running. */
  idle(): Promise<void>;
  /** Flushes what was written, then closes. */
  close(): void;
  destroy(): void;
}

type State = "awaiting-hello" | "awaiting-auth" | "ready" | "closing";
type Parsed = ReturnType<typeof parseRequestLine>;
type Request = Extract<Parsed, { kind: "request" }>;

const PARSE_MESSAGES: Record<number, string> = {
  [JsonRpcCode.parseError]: "parse error",
  [JsonRpcCode.invalidRequest]: "invalid request",
};

class ClientConnection implements Connection {
  private state: State = "awaiting-hello";
  private clientNonce = "";
  private serverNonce = "";
  private inflight = 0;
  private idleWaiters: Array<() => void> = [];
  private readonly decoder: FrameDecoder = createFrameDecoder();
  private readonly handshakeTimer: NodeJS.Timeout;
  private readonly socket: Socket;
  private readonly deps: ConnectionDeps;

  constructor(socket: Socket, deps: ConnectionDeps) {
    this.socket = socket;
    this.deps = deps;
    this.handshakeTimer = setTimeout(() => this.destroy(), HANDSHAKE_TIMEOUT_MS);
    socket.on("data", (chunk) => this.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    socket.on("error", () => undefined); // the close event follows
    socket.on("close", () => {
      this.state = "closing";
      clearTimeout(this.handshakeTimer);
    });
  }

  idle(): Promise<void> {
    return this.inflight === 0 ? Promise.resolve() : new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  close(): void {
    this.state = "closing";
    clearTimeout(this.handshakeTimer);
    this.socket.destroySoon();
  }

  destroy(): void {
    this.state = "closing";
    clearTimeout(this.handshakeTimer);
    this.socket.destroy();
  }

  private isClosing(): boolean {
    return this.state === "closing";
  }

  private write(message: unknown): void {
    this.writeFrame(encodeFrame(message));
  }

  private writeFrame(frame: string): void {
    if (this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(frame);
  }

  /** The client drops the connection on a frame over the cap, so only this request is refused. */
  private writeResult(id: JsonRpcId, name: MethodName, result: unknown): void {
    const frame = encodeFrame(resultResponse(id, result));
    if (Buffer.byteLength(frame) - 1 <= MAX_FRAME_BYTES) return this.writeFrame(frame);
    this.deps.log.warn("result too large", { method: name });
    this.reject(id, JsonRpcCode.refused, "The result is too large to return");
  }

  private reject(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.write(errorResponse(id, code, message, data));
  }

  private rejectAndClose(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.reject(id, code, message, data);
    this.close();
  }

  private onData(chunk: Buffer): void {
    if (this.state === "closing") return;
    let lines: string[];
    try {
      lines = this.decoder.push(chunk);
    } catch (error) {
      if (!(error instanceof FrameTooLargeError)) throw error;
      if (this.state !== "awaiting-hello") this.reject(null, JsonRpcCode.invalidRequest, "frame too large");
      this.close();
      return;
    }
    for (const line of lines) {
      if (this.isClosing()) return;
      this.onLine(parseRequestLine(line));
    }
  }

  private onLine(parsed: Parsed): void {
    if (parsed.kind === "notification") return;
    if (parsed.kind === "error") return this.onBadLine(parsed.id, parsed.code);
    if (this.state === "awaiting-hello") return this.onHello(parsed);
    if (this.state === "awaiting-auth") return this.onAuthenticate(parsed);
    this.onRequest(parsed);
  }

  /** Before `hello` the daemon says nothing: garbage just closes the connection. */
  private onBadLine(id: JsonRpcId | null, code: number): void {
    if (this.state === "awaiting-hello") return this.close();
    this.reject(id, code, PARSE_MESSAGES[code] ?? "invalid request");
    if (this.state !== "ready") this.close();
  }

  private onHello(request: Request): void {
    if (request.method !== "hello") {
      return this.rejectAndClose(request.id, JsonRpcCode.unauthenticated, "Send hello first");
    }
    const params = HelloParamsSchema.safeParse(request.params);
    if (!params.success) return this.rejectAndClose(request.id, JsonRpcCode.invalidParams, "Invalid hello", { paths: paths(params.error.issues) });
    const { protocolVersion, daemonVersion } = this.deps;
    if (!isCompatible(params.data.protocolVersion, protocolVersion)) {
      return this.rejectAndClose(
        request.id,
        JsonRpcCode.protocolMismatch,
        `This facta speaks protocol ${params.data.protocolVersion} but the running Facta daemon (${daemonVersion}) speaks ${protocolVersion}. Run \`facta upgrade\`.`,
        { daemonProtocolVersion: protocolVersion, daemonVersion },
      );
    }
    if (this.deps.isFull) return this.rejectAndClose(request.id, JsonRpcCode.unavailable, TOO_MANY_CONNECTIONS);
    this.clientNonce = params.data.clientNonce;
    this.serverNonce = newNonce();
    this.state = "awaiting-auth";
    this.write(
      resultResponse(request.id, {
        protocolVersion,
        daemonVersion,
        serverNonce: this.serverNonce,
        serverProof: serverProof(this.deps.token, this.clientNonce, this.serverNonce),
      }),
    );
  }

  private onAuthenticate(request: Request): void {
    if (request.method !== "authenticate") {
      return this.rejectAndClose(request.id, JsonRpcCode.unauthenticated, "Authenticate first");
    }
    const params = AuthenticateParamsSchema.safeParse(request.params);
    const expected = clientProof(this.deps.token, this.clientNonce, this.serverNonce);
    if (!params.success || !proofsMatch(expected, params.data.clientProof)) {
      return this.rejectAndClose(request.id, JsonRpcCode.unauthenticated, "Authentication failed");
    }
    clearTimeout(this.handshakeTimer);
    this.state = "ready";
    this.write(resultResponse(request.id, { ok: true }));
  }

  private onRequest(request: Request): void {
    const { id, method } = request;
    if (!Object.hasOwn(METHODS, method)) return this.reject(id, JsonRpcCode.methodNotFound, "Method not found");
    if (this.deps.isShuttingDown()) return this.reject(id, JsonRpcCode.unavailable, "The daemon is shutting down");
    if (this.inflight >= MAX_INFLIGHT_PER_CONNECTION) return this.reject(id, JsonRpcCode.unavailable, "Too many requests in flight");
    const name = method as MethodName;
    const raw = request.params === undefined && name.startsWith("daemon.") ? {} : request.params;
    const params = METHODS[name].params.safeParse(raw);
    if (!params.success) return this.reject(id, JsonRpcCode.invalidParams, "Invalid params", { paths: paths(params.error.issues) });
    void this.run(id, name, params.data);
  }

  private async run(id: JsonRpcId, name: MethodName, params: unknown): Promise<void> {
    this.inflight++;
    try {
      const handler = this.deps.handlers[name] as (p: unknown) => Promise<unknown>;
      this.writeResult(id, name, await handler(params));
    } catch (error) {
      const mapped = toRpcError(error);
      this.deps.log.warn("request failed", { method: name, ...mapped.log });
      this.reject(id, mapped.rpc.code, mapped.rpc.message, mapped.rpc.data);
    } finally {
      this.inflight--;
      if (this.inflight === 0) for (const waiter of this.idleWaiters.splice(0)) waiter();
    }
  }
}

/** Zod issue paths only: never the values, which could be user text. */
function paths(issues: ReadonlyArray<{ path: PropertyKey[] }>): string[] {
  return issues.map((issue) => (issue.path.length === 0 ? "(root)" : issue.path.map(String).join(".")));
}

export function handleConnection(socket: Socket, deps: ConnectionDeps): Connection {
  return new ClientConnection(socket, deps);
}
