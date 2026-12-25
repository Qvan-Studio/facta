import { daemonControl } from "../../src/cli/device-wire.ts";
import { openDaemon } from "../../src/cli/daemon-probe.ts";
import type { DaemonControl } from "../../src/cli/exclusive.ts";
import type { FactaPaths } from "../../src/home/paths.ts";

/*
 * The daemon control of a CLI test: the real lock, a stop over the socket (the test daemon runs in
 * this process, so there is no pid to wait for), and a start that never reaches a service manager.
 */

export interface TestControl extends DaemonControl {
  starts: number;
}

export function testControl(paths: FactaPaths): TestControl {
  const real = daemonControl(paths);
  const control: TestControl = {
    starts: 0,
    lock: () => real.lock(),
    async stop() {
      const client = await openDaemon(paths);
      if (client === null) return false;
      try {
        await client.call("daemon.shutdown", {});
      } finally {
        client.close();
      }
      return true;
    },
    async start() {
      control.starts += 1;
      return false;
    },
  };
  return control;
}
