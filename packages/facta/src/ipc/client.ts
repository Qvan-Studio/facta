import { connect, type Socket } from "node:net";
import { clientProof, newNonce, proofsMatch, serverProof } from "./auth.ts";
import { createFrameDecoder, encodeFrame, type FrameDecoder } from "./framing.ts";
import { JsonRpcResponseSchema, type JsonRpcId } from "./jsonrpc.ts";
import {
  AuthenticateResultSchema,
  HelloResultSchema,
  METHODS,
  type MethodName,
  type MethodParams,
  type MethodResult,
} from "./methods.ts";
import { FACTA_VERSION, IPC_PROTOCOL_VERSION } from "./version.ts";

/*
 * The socket client used by the CLI, the MCP shim and tests. It never sends `authenticate` or a
 * method to a server that cannot prove it holds the token: on Windows any process can create the
 * pipe name first. Client-safe: imports only ipc, Node built-ins and zod.
 */

/** The daemon answered with a JSON-RPC error. `message` is the daemon's own text. */
export class DaemonCallError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "DaemonCallError";
    this.code = code;
    this.data = data;
  }
}

/** The connection failed, closed, or the peer did not behave like a Facta daemon. */
export class DaemonConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DaemonConnectionError";
  }
}

export interface ConnectOptions {
  /** Unix socket path or Windows pipe name (`FactaPaths.socket`). */
  socketPath: string;
  /** The contents of `~/.facta/token`. Never sent: only HMAC proofs of it are. */
  token: string;
  client?: { name: string; version: string };
  /** Tests only: the protocol version announced in `hello`. */
  protocolVersion?: string;
}

export interface DaemonClient {
  call<M extends MethodName>(method: M, params: MethodParams<M>): Promise<MethodResult<M>>;
  close(): void;
}

interface Pending {
  resolve(result: unknown): void;
  reject(error: Error): void;
}

class Transport {
  private readonly pending = new Map<JsonRpcId, Pending>();
  private readonly decoder: FrameDecoder = createFrameDecoder();
  private readonly socket: Socket;
  private nextId = 1;
  private failure: Error | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (chunk) => this.onData(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    socket.on("error", (error) => this.fail(new DaemonConnectionError(`Connection error (${(error as NodeJS.ErrnoException).code ?? error.name})`)));
    socket.on("close", () => this.fail(new DaemonConnectionError("The connection to the Facta daemon closed")));
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.failure !== null) return Promise.reject(this.failure);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(encodeFrame({ jsonrpc: "2.0", id, method, params }));
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    let lines: string[];
    try {
      lines = this.decoder.push(chunk);
    } catch {
      this.fail(new DaemonConnectionError("The daemon sent a frame that is too large"));
      this.socket.destroy();
      return;
    }
    for (const line of lines) this.onLine(line);
  }

  private onLine(line: string): void {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return;
    }
    const response = JsonRpcResponseSchema.safeParse(value);
    if (!response.success || response.data.id === null) return;
    const entry = this.pending.get(response.data.id);
    if (entry === undefined) return;
    this.pending.delete(response.data.id);
    if ("error" in response.data) {
      const { code, message, data } = response.data.error;
      entry.reject(new DaemonCallError(code, message, data));
    } else {
      entry.resolve(response.data.result);
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const entry of this.pending.values()) entry.reject(this.failure);
    this.pending.clear();
  }
}

function openSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    socket.once("connect", () => {
      socket.removeListener("error", onError);
      resolve(socket);
    });
    const onError = (error: Error): void => {
      reject(new DaemonConnectionError(`Cannot connect to the Facta daemon (${(error as NodeJS.ErrnoException).code ?? error.name})`));
    };
    socket.once("error", onError);
  });
}

async function handshake(transport: Transport, options: ConnectOptions): Promise<void> {
  const clientNonce = newNonce();
  const hello = HelloResultSchema.parse(
    await transport.request("hello", {
      protocolVersion: options.protocolVersion ?? IPC_PROTOCOL_VERSION,
      client: options.client ?? { name: "facta-client", version: FACTA_VERSION },
      clientNonce,
    }),
  );
  if (!proofsMatch(serverProof(options.token, clientNonce, hello.serverNonce), hello.serverProof)) {
    throw new DaemonConnectionError(
      "The server on the Facta socket failed the token proof; no request was sent to it",
    );
  }
  AuthenticateResultSchema.parse(
    await transport.request("authenticate", { clientProof: clientProof(options.token, clientNonce, hello.serverNonce) }),
  );
}

/** Connects, verifies the daemon, authenticates. Rejects with DaemonCallError (-32001 on a protocol mismatch) or DaemonConnectionError. */
export async function connectDaemon(options: ConnectOptions): Promise<DaemonClient> {
  const socket = await openSocket(options.socketPath);
  const transport = new Transport(socket);
  try {
    await handshake(transport, options);
  } catch (error) {
    transport.close();
    throw error;
  }
  return {
    async call(method, params) {
      const raw = await transport.request(method, params);
      const parsed = METHODS[method].result.safeParse(raw);
      if (!parsed.success) throw new DaemonConnectionError(`The daemon's ${method} result does not match this client's schema`);
      return parsed.data as MethodResult<typeof method>;
    },
    close: () => transport.close(),
  };
}
