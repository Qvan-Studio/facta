import { randomBytes } from "node:crypto";
import { b64uEncode } from "@qvan-studio/facta-protocol";
import { parseRelayConfig, startRelay, type RunningRelay } from "@qvan-studio/facta-relay";
import { afterEach } from "vitest";
import { createHttpTransport } from "../../src/adapters/transport-http/transport-http.ts";
import type { Transport } from "../../src/core/ports/index.ts";
import { useTempDirs } from "./temp-dir.ts";

/** Real relays on port 0, each in its own temporary directory. Call inside `describe`. */
export function useRelays(
  extraArgs: readonly string[] = [],
): (now?: () => number) => Promise<RunningRelay & { dataDir: string }> {
  const tempDir = useTempDirs();
  const running: RunningRelay[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((relay) => relay.close()));
  });
  return async (now) => {
    const dataDir = await tempDir();
    const config = parseRelayConfig(["--port", "0", "--data-dir", dataDir, "--requests-per-minute", "100000", ...extraArgs], {});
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
