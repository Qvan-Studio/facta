import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { npxCommand } from "../../home/npx-command.ts";
import {
  BGE_BASE_Q8,
  fingerprintOf,
  modelDir,
  modelFileUrl,
  type ModelFile,
  type ModelManifest,
} from "./manifest.ts";

const DEFAULT_BASE_URL = "https://huggingface.co";
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [1000, 4000];
const DEFAULT_LOCK_POLL_MS = 500;
const DEFAULT_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const LOCK_FILE = ".download.lock";
const VERIFIED_FILE = "verified.json";
const RETRY_HINT =
  `Check your network connection and run \`${npxCommand("init")}\` again. To use a mirror, set FACTA_MODEL_BASE_URL.`;

export interface EnsureModelOptions {
  readonly manifest?: ModelManifest;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  /** Existing files: size check (default) or re-hash. */
  readonly verify?: "size" | "full";
  readonly signal?: AbortSignal;
  readonly onProgress?: (e: { file: string; receivedBytes: number; totalBytes: number }) => void;
  /** Test-only: waits between attempts after a network error or 5xx. Default [1000, 4000]. */
  readonly retryDelaysMs?: readonly number[];
  /** Test-only: poll interval while another process holds the lock. Default 500. */
  readonly lockPollMs?: number;
  /** Test-only: how long to wait for another process's download. Default 10 minutes. */
  readonly lockTimeoutMs?: number;
}

export class ModelDownloadError extends Error {
  readonly url: string;
  /** True for network errors and 5xx; false for 4xx. */
  readonly retryable: boolean;
  constructor(url: string, detail: string, retryable: boolean, cause?: unknown) {
    super(`Could not download ${url}: ${detail}. ${RETRY_HINT}`, { cause });
    this.name = "ModelDownloadError";
    this.url = url;
    this.retryable = retryable;
  }
}

export class ModelIntegrityError extends Error {
  readonly url: string;
  readonly expected: string;
  readonly actual: string;
  constructor(file: string, url: string, expected: string, actual: string) {
    super(`Downloaded ${file} from ${url} does not match its pinned hash: expected ${expected}, got ${actual}. ${RETRY_HINT}`);
    this.name = "ModelIntegrityError";
    this.url = url;
    this.expected = expected;
    this.actual = actual;
  }
}

interface Verified {
  readonly revision: string;
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
}

async function sizeOf(path: string): Promise<number | undefined> {
  try {
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

async function sha256OfFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  const handle = await open(path, "r");
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk as Buffer);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function filesHaveRightSize(dir: string, m: ModelManifest): Promise<boolean> {
  for (const f of m.files) {
    if ((await sizeOf(join(dir, f.path))) !== f.bytes) return false;
  }
  return true;
}

async function verifiedMatches(dir: string, m: ModelManifest): Promise<boolean> {
  let parsed: Verified;
  try {
    parsed = JSON.parse(await readFile(join(dir, VERIFIED_FILE), "utf8")) as Verified;
  } catch {
    return false;
  }
  if (parsed?.revision !== m.revision || !Array.isArray(parsed.files)) return false;
  return m.files.every((f) => parsed.files.some((p) => p?.path === f.path && p.sha256 === f.sha256));
}

/** Size check of every file plus a verified.json matching the manifest; no hashing. */
export async function checkModelFiles(
  modelsDir: string,
  m: ModelManifest = BGE_BASE_Q8,
): Promise<"ok" | "missing"> {
  const dir = modelDir(modelsDir, m);
  return (await filesHaveRightSize(dir, m)) && (await verifiedMatches(dir, m)) ? "ok" : "missing";
}

interface Resolved {
  readonly manifest: ModelManifest;
  readonly baseUrl: string;
  readonly fetch: typeof globalThis.fetch;
  readonly verify: "size" | "full";
  readonly signal: AbortSignal | undefined;
  readonly onProgress: EnsureModelOptions["onProgress"];
  readonly retryDelaysMs: readonly number[];
  readonly lockPollMs: number;
  readonly lockTimeoutMs: number;
}

function resolveOptions(opts: EnsureModelOptions): Resolved {
  return {
    manifest: opts.manifest ?? BGE_BASE_Q8,
    baseUrl: (opts.baseUrl ?? process.env.FACTA_MODEL_BASE_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
    fetch: opts.fetch ?? globalThis.fetch,
    verify: opts.verify ?? "size",
    signal: opts.signal,
    onProgress: opts.onProgress,
    retryDelaysMs: opts.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS,
    lockPollMs: opts.lockPollMs ?? DEFAULT_LOCK_POLL_MS,
    lockTimeoutMs: opts.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
  };
}

/**
 * Downloads the pinned model once into `<modelsDir>/<repo>/<revision>/` and verifies it.
 * `modelsDir` comes from the caller; this adapter does not resolve FACTA_HOME.
 */
export async function ensureModel(
  modelsDir: string,
  opts: EnsureModelOptions = {},
): Promise<{ fingerprint: string; downloaded: boolean; modelDir: string }> {
  const o = resolveOptions(opts);
  const dir = modelDir(modelsDir, o.manifest);
  const result = (downloaded: boolean) => ({ fingerprint: fingerprintOf(o.manifest), downloaded, modelDir: dir });

  if (await isComplete(dir, o)) return result(false);
  await mkdir(modelsDir, { recursive: true });
  const downloaded = await withDownloadLock(modelsDir, o, async () => {
    // Another process may have finished while we waited for the lock.
    if (await isComplete(dir, o)) return false;
    return fetchMissingFiles(dir, o);
  });
  return result(downloaded);
}

async function isComplete(dir: string, o: Resolved): Promise<boolean> {
  if (!(await filesHaveRightSize(dir, o.manifest))) return false;
  if (o.verify === "full") {
    for (const f of o.manifest.files) {
      if ((await sha256OfFile(join(dir, f.path))) !== f.sha256) return false;
    }
  }
  // Without a matching verified.json the embedder treats the model as missing, so the slow
  // path must run and write it, even when every file is already correct.
  return verifiedMatches(dir, o.manifest);
}

// Partial names are unique per attempt, so a download killed mid-file leaves its partial behind
// for good. Called while holding the lock, when no other download of ours is running.
async function removeLeftoverPartials(dir: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { recursive: true, withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isFile() && e.name.endsWith(".partial")) await rm(join(e.parentPath, e.name), { force: true });
  }
}

async function fetchMissingFiles(dir: string, o: Resolved): Promise<boolean> {
  await removeLeftoverPartials(dir);
  let downloaded = false;
  for (const file of o.manifest.files) {
    if (await fileIsGood(dir, file)) continue;
    await downloadFile(dir, file, o);
    downloaded = true;
  }
  const verified: Verified = {
    revision: o.manifest.revision,
    files: o.manifest.files.map((f) => ({ path: f.path, sha256: f.sha256 })),
  };
  await writeFile(join(dir, VERIFIED_FILE), JSON.stringify(verified, null, 2));
  return downloaded;
}

// Only reached when verified.json does not vouch for the directory, so a file of the right size
// may not have come from ensureModel: hash it before keeping it (well under a second for 110 MB).
async function fileIsGood(dir: string, file: ModelFile): Promise<boolean> {
  const path = join(dir, file.path);
  if ((await sizeOf(path)) !== file.bytes) return false;
  return (await sha256OfFile(path)) === file.sha256;
}

async function downloadFile(dir: string, file: ModelFile, o: Resolved): Promise<void> {
  const url = modelFileUrl(o.baseUrl, o.manifest, file);
  const target = join(dir, file.path);
  let integrityRetries = 0;
  let networkRetries = 0;
  for (;;) {
    o.signal?.throwIfAborted();
    try {
      await downloadOnce(url, target, file, o);
      return;
    } catch (error) {
      if (o.signal?.aborted) throw error;
      if (error instanceof ModelIntegrityError && integrityRetries < 1) {
        integrityRetries += 1;
      } else if (error instanceof ModelDownloadError && error.retryable && networkRetries < o.retryDelaysMs.length) {
        await delay(o.retryDelaysMs[networkRetries]!, undefined, o.signal ? { signal: o.signal } : {});
        networkRetries += 1;
      } else {
        throw error;
      }
    }
  }
}

async function downloadOnce(url: string, target: string, file: ModelFile, o: Resolved): Promise<void> {
  // Unique per attempt: a second writer (two processes taking over one stale lock) must never
  // share this file, because the hash checked below is of this stream, not of the bytes on disk.
  const partial = `${target}.${randomUUID()}.partial`;
  await mkdir(dirname(target), { recursive: true });
  try {
    const actual = await streamToPartial(url, partial, file, o);
    if (actual !== file.sha256) throw new ModelIntegrityError(file.path, url, file.sha256, actual);
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** Streams the body into `partial`, hashing as it goes; returns the hex digest, or a size note. */
async function streamToPartial(url: string, partial: string, file: ModelFile, o: Resolved): Promise<string> {
  const response = await requestFile(url, o);
  const hash = createHash("sha256");
  const handle = await open(partial, "w");
  let received = 0;
  try {
    for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
      received += chunk.byteLength;
      if (received > file.bytes) return `more than ${file.bytes} bytes`;
      hash.update(chunk);
      await handle.write(chunk);
      o.onProgress?.({ file: file.path, receivedBytes: received, totalBytes: file.bytes });
    }
    if (received !== file.bytes) return `${received} bytes instead of ${file.bytes}`;
    await handle.sync();
  } catch (error) {
    if (o.signal?.aborted) throw error;
    throw new ModelDownloadError(url, `the download was interrupted (${describe(error)})`, true, error);
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

async function requestFile(url: string, o: Resolved): Promise<Response & { body: ReadableStream<Uint8Array> }> {
  let response: Response;
  try {
    response = await o.fetch(url, o.signal ? { signal: o.signal } : {});
  } catch (error) {
    if (o.signal?.aborted) throw error;
    throw new ModelDownloadError(url, `network error (${describe(error)})`, true, error);
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel().catch(() => undefined);
    throw new ModelDownloadError(url, `server answered ${response.status}`, response.status >= 500);
  }
  return response as Response & { body: ReadableStream<Uint8Array> };
}

function describe(error: unknown): string {
  const cause = error instanceof Error ? (error.cause as { code?: string } | undefined) : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return cause?.code ? `${message}: ${cause.code}` : message;
}

function pidIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function tryTakeLock(path: string): Promise<boolean> {
  try {
    const handle = await open(path, "wx");
    try {
      await handle.writeFile(String(process.pid));
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

// An unreadable lock (just created, pid not written yet) counts as held.
async function lockIsStale(path: string): Promise<boolean> {
  try {
    const pid = Number.parseInt(await readFile(path, "utf8"), 10);
    return Number.isInteger(pid) && pid > 0 && !pidIsAlive(pid);
  } catch {
    return false;
  }
}

async function withDownloadLock<T>(modelsDir: string, o: Resolved, work: () => Promise<T>): Promise<T> {
  const path = join(modelsDir, LOCK_FILE);
  const deadline = Date.now() + o.lockTimeoutMs;
  while (!(await tryTakeLock(path))) {
    if (await lockIsStale(path)) {
      await rm(path, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `Another Facta process is still downloading the model (lock ${path}). Wait for it, or delete the lock if no download is running, then run \`${npxCommand("init")}\` again.`,
      );
    }
    await delay(o.lockPollMs, undefined, o.signal ? { signal: o.signal } : {});
  }
  try {
    return await work();
  } finally {
    await rm(path, { force: true });
  }
}
