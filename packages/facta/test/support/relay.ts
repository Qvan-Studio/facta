import { randomBytes } from "node:crypto";
import { b64uEncode } from "@qvan-studio/facta-protocol";
import { parseRelayConfig, startRelay, type RunningRelay } from "@qvan-studio/facta-relay";
import { afterEach } from "vitest";
import { createHttpTransport } from "../../src/adapters/transport-http/transport-http.ts";
import type { Transport } from "../../src/core/ports/index.ts";
import { useTempDirs } from "./temp-dir.ts";

export interface RelayOptions {
  readonly requestsPerMinute?: number;
  /** An earlier relay's, to start again over what it stored. */
  readonly dataDir?: string;
  /** When set, the relay creates a group only for a request that carries it. */
  readonly createToken?: string;
}

type StartRelay = (now?: () => number, options?: RelayOptions) => Promise<RunningRelay & { dataDir: string }>;

const relayEnv = ({ createToken }: RelayOptions): Record<string, string> =>
  createToken === undefined ? {} : { FACTA_RELAY_CREATE_TOKEN: createToken };

/** Real relays on port 0, each in its own temporary directory. Call inside `describe`. */
export function useRelays(extraArgs: readonly string[] = []): StartRelay {
  const tempDir = useTempDirs();
  const running: RunningRelay[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((relay) => relay.close()));
  });
  return async (now, options = {}) => {
    const dataDir = options.dataDir ?? (await tempDir());
    const limit = String(options.requestsPerMinute ?? 100_000);
    const config = parseRelayConfig(["--port", "0", "--data-dir", dataDir, "--requests-per-minute", limit, ...extraArgs], relayEnv(options));
    const relay = await startRelay(config, { log: () => undefined, ...(now === undefined ? {} : { now }) });
    running.push(relay);
    return { ...relay, dataDir };
  };
}

export interface SignerOptions {
  readonly baseUrl: string;
  readonly syncGroupId: string;
  readonly deviceId: string;
  readonly sign: (message: Uint8Array) => string;
  readonly nowMs?: () => number;
}

export function httpTransport(options: SignerOptions): Transport {
  return createHttpTransport({ nowMs: Date.now, nonce: () => b64uEncode(randomBytes(16)), ...options });
}
