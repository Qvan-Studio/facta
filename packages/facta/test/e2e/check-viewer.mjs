import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { factaNode } from "./assert-install.mjs";
import { installedPackage, shutdownDaemon } from "./daemon-control.mjs";
import { run } from "./run.mjs";

/*
 * The installed copy serves the page `bun run build` made: the launch URL comes from
 * `facta viewer --no-open`, and the page and every file in the served list answer 200. No unit
 * test covers this path, since they run from source and inject their own files.
 */

const STARTS_WITHIN_MS = 60_000;
const POLL_MS = 200;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `facta viewer`, which never starts the daemon, until the one started here answers. */
async function launchUrl(node, entry, env) {
  const deadline = Date.now() + STARTS_WITHIN_MS;
  for (;;) {
    const result = await run(node, [entry, "viewer", "--no-open"], { env, quiet: true });
    const url = /^Opening (http:\/\/127\.0\.0\.1:\d+\/viewer)#code=/m.exec(result.stdout)?.[1];
    if (result.code === 0 && url !== undefined) return url;
    assert.ok(Date.now() < deadline, `facta viewer gave no URL (exit ${result.code}): ${result.stderr}`);
    await sleep(POLL_MS);
  }
}

async function servedFiles(home) {
  const module = pathToFileURL(join(installedPackage(home), "dist", "viewer", "assets.js")).href;
  return (await import(module)).VIEWER_ASSET_FILES;
}

export async function checkViewer(home, env) {
  const node = factaNode(home);
  const entry = join(installedPackage(home), "bin", "facta.js");
  const daemon = spawn(node, [entry, "daemon"], { env, stdio: "ignore", windowsHide: true });
  let failed;
  daemon.once("error", (error) => (failed = error));
  try {
    const page = await launchUrl(node, entry, env);
    const files = (await servedFiles(home)).filter((name) => name !== "index.html");
    for (const url of [page, ...files.map((name) => new URL(`/viewer/assets/${name}`, page).href)]) {
      const { status } = await fetch(url);
      assert.equal(status, 200, `${new URL(url).pathname} answered ${status}`);
    }
    process.stdout.write(`viewer: the page and ${files.length} files answered 200\n`);
  } finally {
    // The child is ours, so it is killed only when asking it to stop did not work.
    if (!(await shutdownDaemon(home))) daemon.kill();
    assert.equal(failed, undefined, "the daemon could not be started");
  }
}
