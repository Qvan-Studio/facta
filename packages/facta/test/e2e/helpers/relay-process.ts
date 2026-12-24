import { mkdir } from "node:fs/promises";
import { connect, createServer, type AddressInfo } from "node:net";
import { hasExited, isolatedEnv, start, stop, waitFor, type Started } from "./processes.ts";

/* `facta relay` as its own process, on a port that stays the same over a restart. */

const LISTENS_WITHIN_MS = 20_000;

export interface RelayProcess {
  readonly url: string;
  /** Returns once the process is gone and nothing listens on the port. */
  stop(): Promise<void>;
  /** The same port and data directory. */
  restart(): Promise<void>;
  /** Everything it printed, over all its starts. */
  log(): string;
}

/** A port that is free now, to use twice. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => (socket.destroy(), resolve(false)));
    socket.once("error", () => resolve(true));
  });
}

export async function startRelay(o: {
  readonly entry: string;
  readonly root: string;
  readonly dataDir: string;
  readonly port: number;
}): Promise<RelayProcess> {
  const url = `http://127.0.0.1:${o.port}`;
  const env = isolatedEnv(o.root, "relay-home");
  await mkdir(o.dataDir, { recursive: true });
  const args = [o.entry, "relay", "--data-dir", o.dataDir, "--host", "127.0.0.1", "--port", String(o.port), "--log-level", "debug"];

  const starts: Started[] = [];

  async function launch(): Promise<Started> {
    const started = start(process.execPath, args, { env });
    starts.push(started);
    await waitFor("the relay to listen", LISTENS_WITHIN_MS, () => {
      if (hasExited(started.child)) throw new Error(`the relay stopped: ${started.output.stderr}`);
      return started.output.stdout.includes(`facta relay listening on ${url}\n`);
    });
    const health = await fetch(`${url}/healthz`);
    if (health.status !== 200) throw new Error(`/healthz answered ${health.status}`);
    return started;
  }

  let relay = await launch();
  return {
    url,
    async stop() {
      await stop(relay, "the relay");
      if (!(await refuses(o.port))) throw new Error("something still listens on the relay's port");
    },
    async restart() {
      relay = await launch();
    },
    log: () => starts.map(({ output }) => output.stdout + output.stderr).join(""),
  };
}
