import { readDaemonInfo } from "../home/daemon-info.ts";
import { factaPaths } from "../home/paths.ts";
import { readToken } from "../home/token.ts";

export interface Endpoint {
  readonly port: number;
  readonly token: string;
}

/**
 * Where the running daemon listens, or null. daemon.json survives a crash, and its port may since
 * belong to another process, even another user's: the token and the prompt are sent only while the
 * recorded pid is alive and ours. `signalProcess` throws for a dead pid (ESRCH) and for another
 * user's (EPERM); both mean "no daemon".
 */
export async function daemonEndpoint(env: NodeJS.ProcessEnv, signalProcess: (pid: number) => void): Promise<Endpoint | null> {
  const paths = factaPaths(env);
  const info = await readDaemonInfo(paths);
  if (info === null || info.httpPort === null || info.httpPort === 0) return null;
  try {
    signalProcess(info.pid);
  } catch {
    return null;
  }
  const token = await readToken(paths);
  return token === null ? null : { port: info.httpPort, token };
}
