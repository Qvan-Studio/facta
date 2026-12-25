import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseRelayConfig, startRelay, type RunningRelay } from "@qvan-studio/facta-relay";
import { afterEach } from "vitest";

/** The same relay data served again with `left` bytes of room in its one group. Call inside `describe`. */
export function useNearlyFull() {
  const running: RunningRelay[] = [];
  afterEach(async () => {
    await Promise.all(running.splice(0).map((relay) => relay.close()));
  });
  return async (dataDir: string, left: number): Promise<string> => {
    const db = new DatabaseSync(join(dataDir, "relay.db"), { readOnly: true });
    const { used } = db.prepare("SELECT bytes_used AS used FROM groups").get() as { used: number };
    db.close();
    const args = ["--port", "0", "--data-dir", dataDir, "--max-group-bytes", String(used + left)];
    const relay = await startRelay(parseRelayConfig([...args, "--requests-per-minute", "100000"], {}), {
      log: () => undefined,
    });
    running.push(relay);
    return relay.url;
  };
}
