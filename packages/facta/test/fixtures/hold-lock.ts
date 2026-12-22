// Child-process fixture for test/adapters/sqlite/process-lock.test.ts: takes the lock named by
// argv[2], prints "ready" once it holds it, then waits to be killed. Run with process.execPath
// directly (Node strips the types), so it needs no loader.
import { acquireProcessLock } from "../../src/adapters/sqlite/process-lock.ts";

const lockPath = process.argv[2];
if (lockPath === undefined) throw new Error("usage: hold-lock.ts <lock path>");
acquireProcessLock(lockPath);
process.stdout.write("ready\n");
setInterval(() => undefined, 60_000);
