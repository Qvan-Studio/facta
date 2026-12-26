import { join } from "node:path";
import type { FactaPaths } from "./paths.ts";

/*
 * Every name Facta creates under its home besides the installed programs (`current`, `versions/`)
 * and the data of a relay (`relay/`, `facta relay`): what `facta uninstall --purge` deletes. A new
 * file under the home belongs in this list.
 */

export const SPAWN_LOCK_FILE = "daemon.spawn.lock";
export const RELAY_DIR = "relay";
/** The Windows task definition. */
export const SERVICE_DIR = "service";
export const TASK_FILE = "facta-task.xml";

/** What `writeFileAtomic` leaves behind when it is killed. */
const ATOMIC_TEMP = /\.tmp-[0-9a-f]{12}$/;

export interface DataNames {
  readonly files: readonly string[];
  /** Folders that are Facta's as a whole. */
  readonly dirs: readonly string[];
  /** Folders of which only the listed `files` are Facta's. */
  readonly sharedDirs: readonly string[];
  /** A name in `dir` that is an unfinished write of one of the files. */
  isTemp(dir: string, name: string): boolean;
}

export function dataNames(paths: FactaPaths): DataNames {
  const { home } = paths;
  const service = join(home, SERVICE_DIR);
  const atomic = [paths.config, paths.daemonInfo, join(service, TASK_FILE)];
  return {
    files: [
      paths.db,
      `${paths.db}-wal`,
      `${paths.db}-shm`,
      `${paths.db}-journal`,
      paths.token,
      paths.config,
      paths.daemonInfo,
      paths.lock,
      `${paths.lock}-journal`,
      join(home, SPAWN_LOCK_FILE),
      join(home, "daemon.sock"),
      join(service, TASK_FILE),
    ],
    dirs: [paths.keysDir, paths.logsDir, paths.modelsDir],
    sharedDirs: [service],
    isTemp: (dir, name) => ATOMIC_TEMP.test(name) && atomic.includes(join(dir, name.replace(ATOMIC_TEMP, ""))),
  };
}
