import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/* Asking the daemon for its status and stopping it, through the installed package's own client. */

/** How long the daemon may take to exit after `daemon.shutdown`. */
const EXIT_WITHIN_MS = 15_000;
/** How long the model may take to load and embed, on a slow runner. */
const INDEXED_WITHIN_MS = 120_000;
const POLL_MS = 100;

export const installedPackage = (home) => join(home, ".facta", "current", "node_modules", "@qvan-studio", "facta");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The pid in daemon.json, or null. */
export async function daemonPid(home) {
  try {
    return JSON.parse(await readFile(join(home, ".facta", "daemon.json"), "utf8")).pid;
  } catch {
    return null;
  }
}

/** A connected client, or null when Facta is not installed there or no daemon answers. */
async function connect(home) {
  const load = (file) => import(pathToFileURL(join(installedPackage(home), "dist", file)).href);
  try {
    const [{ factaPaths }, { readToken }, { connectDaemon }] = await Promise.all(["home/paths.js", "home/token.js", "ipc/client.js"].map(load));
    const paths = factaPaths({ HOME: home, USERPROFILE: home });
    const token = await readToken(paths);
    return token === null ? null : await connectDaemon({ socketPath: paths.socket, token });
  } catch {
    return null;
  }
}

/** Waits until every saved memory has its vector: the model then loaded and ran. */
export async function waitForIndexing(home) {
  const client = await connect(home);
  if (client === null) throw new Error("No daemon answers");
  try {
    const deadline = Date.now() + INDEXED_WITHIN_MS;
    while ((await client.call("daemon.status", {})).embedBacklog > 0) {
      if (Date.now() > deadline) throw new Error(`The daemon did not embed the memory within ${INDEXED_WITHIN_MS} ms`);
      await sleep(POLL_MS);
    }
  } finally {
    client.close();
  }
}

/** `daemon.shutdown`, then the process's exit. Returns false when no daemon answered. */
export async function shutdownDaemon(home) {
  const client = await connect(home);
  if (client === null) return false;
  const pid = await daemonPid(home);
  try {
    await client.call("daemon.shutdown", {});
  } finally {
    client.close();
  }
  if (pid === null) return true;
  const deadline = Date.now() + EXIT_WITHIN_MS;
  while (isAlive(pid)) {
    if (Date.now() > deadline) {
      process.kill(pid, "SIGKILL"); // it proved it holds this home's token, so it is ours
      throw new Error(`The daemon (pid ${pid}) did not exit within ${EXIT_WITHIN_MS} ms of daemon.shutdown`);
    }
    await sleep(POLL_MS);
  }
  return true;
}
