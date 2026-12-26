import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkModelFiles,
  ensureModel,
  ModelDownloadError,
  ModelIntegrityError,
} from "../../../src/adapters/embedder-onnx/model-files.ts";
import type { ModelManifest } from "../../../src/adapters/embedder-onnx/manifest.ts";
import { modelDir } from "../../../src/adapters/embedder-onnx/manifest.ts";
import { useTempDirs } from "../../support/temp-dir.ts";

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");

const CONTENTS: Readonly<Record<string, string>> = {
  "config.json": '{"made":"up"}',
  "onnx/tiny.onnx": "x".repeat(5000),
};

const MANIFEST: ModelManifest = {
  repo: "example-org/tiny-model",
  revision: "0123456789abcdef0123456789abcdef01234567",
  dtype: "q8",
  pooling: "cls",
  dimensions: 768,
  files: Object.entries(CONTENTS).map(([path, body]) => ({
    path,
    bytes: Buffer.byteLength(body),
    sha256: sha256(body),
  })),
};

// Test-only knobs so the suite does not wait 1 s + 4 s of backoff or 500 ms lock polls.
const FAST = { retryDelaysMs: [1, 1], lockPollMs: 5 } as const;

type Handler = (req: IncomingMessage, res: ServerResponse, path: string) => void;

interface TestServer {
  readonly baseUrl: string;
  readonly requests: string[];
  readonly server: Server;
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

async function startServer(handler: Handler): Promise<TestServer> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const path = (req.url ?? "").replace(`/${MANIFEST.repo}/resolve/${MANIFEST.revision}/`, "");
    requests.push(path);
    handler(req, res, path);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, requests, server };
}

const serveContents: Handler = (_req, res, path) => {
  const body = CONTENTS[path];
  if (body === undefined) {
    res.writeHead(404).end("nope");
    return;
  }
  res.writeHead(200, { "content-length": Buffer.byteLength(body) }).end(body);
};

async function listFiles(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

// A pid that was alive a moment ago and is not any more.
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""]);
  const pid = child.pid!;
  await new Promise((resolve) => child.on("exit", resolve));
  return pid;
}

describe("ensureModel", () => {
  const makeDir = useTempDirs();

  it("downloads every file, verifies it and reports downloaded: true", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer(serveContents);

    const result = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    expect(result.downloaded).toBe(true);
    expect(result.modelDir).toBe(modelDir(dir, MANIFEST));
    expect(result.fingerprint).toContain(MANIFEST.revision);
    for (const [path, body] of Object.entries(CONTENTS)) {
      expect(await readFile(join(result.modelDir, path), "utf8")).toBe(body);
    }
    expect(existsSync(join(dir, ".download.lock"))).toBe(false);
    expect(await checkModelFiles(dir, MANIFEST)).toBe("ok");
  });

  it("makes no request on a second call and reports downloaded: false", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);
    await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    const before = requests.length;

    const second = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    expect(second.downloaded).toBe(false);
    expect(requests.length).toBe(before);
  });

  it("hashes files it did not verify itself (no verified.json) and fetches a wrong one again", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);
    const target = modelDir(dir, MANIFEST);
    // Placed by something other than ensureModel: right sizes, one file with the wrong bytes.
    await mkdir(join(target, "onnx"), { recursive: true });
    await writeFile(join(target, "config.json"), CONTENTS["config.json"]!);
    await writeFile(join(target, "onnx/tiny.onnx"), "y".repeat(5000));

    const result = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    expect(result.downloaded).toBe(true);
    expect(requests).toEqual(["onnx/tiny.onnx"]);
    expect(await readFile(join(target, "onnx/tiny.onnx"), "utf8")).toBe(CONTENTS["onnx/tiny.onnx"]);
    expect(await checkModelFiles(dir, MANIFEST)).toBe("ok");
  });

  it("re-hashes existing files with verify: 'full' and fetches a corrupted one again", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);
    const first = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    // Same size, different bytes: a size check cannot see it.
    await writeFile(join(first.modelDir, "onnx/tiny.onnx"), "y".repeat(5000));

    const sizeOnly = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    expect(sizeOnly.downloaded).toBe(false);

    const before = requests.length;
    const full = await ensureModel(dir, { manifest: MANIFEST, baseUrl, verify: "full", ...FAST });
    expect(full.downloaded).toBe(true);
    expect(requests.slice(before)).toEqual(["onnx/tiny.onnx"]);
    expect(await readFile(join(first.modelDir, "onnx/tiny.onnx"), "utf8")).toBe(CONTENTS["onnx/tiny.onnx"]);
  });

  it("with verify: 'full', vouches for correct files that lack verified.json without fetching", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);
    const first = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    await rm(join(first.modelDir, "verified.json"));
    const before = requests.length;

    const full = await ensureModel(dir, { manifest: MANIFEST, baseUrl, verify: "full", ...FAST });

    expect(full.downloaded).toBe(false);
    expect(requests.length).toBe(before);
    expect(await checkModelFiles(dir, MANIFEST)).toBe("ok");
  });

  it("retries a hash mismatch once, then throws ModelIntegrityError and leaves no file", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer((_req, res, path) => {
      const body = path === "config.json" ? CONTENTS[path] : "z".repeat(5000);
      res.writeHead(200, { "content-length": Buffer.byteLength(body ?? "") }).end(body);
    });

    const error = (await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST }).catch(
      (e: unknown) => e,
    )) as ModelIntegrityError;

    expect(error).toBeInstanceOf(ModelIntegrityError);
    expect(error.url).toBe(`${baseUrl}/${MANIFEST.repo}/resolve/${MANIFEST.revision}/onnx/tiny.onnx`);
    expect(error.expected).toBe(sha256(CONTENTS["onnx/tiny.onnx"]!));
    expect(error.actual).toBe(sha256("z".repeat(5000)));
    expect(error.message).toContain("onnx/tiny.onnx");
    expect(error.message).toContain(error.url);
    expect(error.message).toContain(error.expected);
    expect(error.message).toContain(error.actual);
    expect(requests.filter((p) => p === "onnx/tiny.onnx").length).toBe(2);
    expect(await listFiles(modelDir(dir, MANIFEST))).toEqual([join(modelDir(dir, MANIFEST), "config.json")]);
    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");
  });

  it("succeeds after two 500 answers", async () => {
    const dir = await makeDir();
    let failures = 0;
    const { baseUrl } = await startServer((req, res, path) => {
      if (path === "config.json" && failures < 2) {
        failures += 1;
        res.writeHead(500).end("boom");
        return;
      }
      serveContents(req, res, path);
    });

    const result = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    expect(result.downloaded).toBe(true);
    expect(failures).toBe(2);
  });

  it("gives up after three attempts on a persistent 503", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer((_req, res) => res.writeHead(503).end());

    await expect(ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST })).rejects.toBeInstanceOf(
      ModelDownloadError,
    );
    expect(requests.length).toBe(3);
  });

  it("does not retry a 404 and puts the URL and the hint in the message", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer((_req, res) => res.writeHead(404).end());

    const error = (await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST }).catch(
      (e: unknown) => e,
    )) as ModelDownloadError;

    expect(error).toBeInstanceOf(ModelDownloadError);
    expect(requests.length).toBe(1);
    expect(error.url).toBe(`${baseUrl}/${MANIFEST.repo}/resolve/${MANIFEST.revision}/${requests[0]}`);
    expect(error.message).toContain(error.url);
    expect(error.message).toContain(
      "Check your network connection and run `npx --ignore-scripts @qvan-studio/facta init` again. To use a mirror, set FACTA_MODEL_BASE_URL.",
    );
  });

  it("throws ModelDownloadError when the server is unreachable", async () => {
    const dir = await makeDir();
    const { baseUrl, server } = await startServer(serveContents);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });

    await expect(ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST })).rejects.toBeInstanceOf(
      ModelDownloadError,
    );
  });

  it("never leaves a file at the final path when the body is cut mid-stream", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer((_req, res, path) => {
      const body = CONTENTS[path]!;
      res.writeHead(200, { "content-length": Buffer.byteLength(body) });
      res.write(body.slice(0, 5));
      setTimeout(() => res.destroy(), 5);
    });

    await expect(ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST })).rejects.toBeInstanceOf(
      ModelDownloadError,
    );
    expect(await listFiles(modelDir(dir, MANIFEST))).toEqual([]);
    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");
  });

  it("honors FACTA_MODEL_BASE_URL when no baseUrl is given", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);
    const previous = process.env.FACTA_MODEL_BASE_URL;
    process.env.FACTA_MODEL_BASE_URL = baseUrl;
    try {
      await ensureModel(dir, { manifest: MANIFEST, ...FAST });
    } finally {
      if (previous === undefined) delete process.env.FACTA_MODEL_BASE_URL;
      else process.env.FACTA_MODEL_BASE_URL = previous;
    }
    expect(requests.length).toBe(MANIFEST.files.length);
  });

  it("stops on abort and removes the partial file and the lock", async () => {
    const dir = await makeDir();
    const controller = new AbortController();
    const { baseUrl } = await startServer((_req, res) => {
      res.writeHead(200, { "content-length": 5000 });
      res.write("x".repeat(100)); // then stall
      setTimeout(() => controller.abort(), 20);
    });

    await expect(
      ensureModel(dir, { manifest: MANIFEST, baseUrl, signal: controller.signal, ...FAST }),
    ).rejects.toThrow();
    expect(await listFiles(modelDir(dir, MANIFEST))).toEqual([]);
    expect(existsSync(join(dir, ".download.lock"))).toBe(false);
  });

  it("keeps its partial file apart from another writer's, so it never renames mixed bytes", async () => {
    const dir = await makeDir();
    const target = modelDir(dir, MANIFEST);
    const body = CONTENTS["onnx/tiny.onnx"]!;
    const { baseUrl } = await startServer((req, res, path) => {
      if (path !== "onnx/tiny.onnx") return serveContents(req, res, path);
      res.writeHead(200, { "content-length": Buffer.byteLength(body) });
      res.write(body.slice(0, 100));
      setTimeout(() => {
        // A second process that also took over a stale lock writes the same file meanwhile.
        writeFileSync(join(target, "onnx/tiny.onnx.partial"), "z".repeat(50));
        res.end(body.slice(100));
      }, 20);
    });

    await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    expect(await readFile(join(target, "onnx/tiny.onnx"), "utf8")).toBe(body);
  });

  it("removes partial files a killed download left behind", async () => {
    const dir = await makeDir();
    const target = modelDir(dir, MANIFEST);
    const { baseUrl } = await startServer(serveContents);
    await mkdir(join(target, "onnx"), { recursive: true });
    await writeFile(join(target, "onnx/tiny.onnx.0f0f0f0f-made-up.partial"), "x".repeat(10));
    await writeFile(join(target, "config.json.partial"), "x");

    await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    const left = (await listFiles(target)).filter((f) => f.endsWith(".partial"));
    expect(left).toEqual([]);
  });

  it("downloads each file once for two concurrent calls", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);

    const [a, b] = await Promise.all([
      ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST }),
      ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST }),
    ]);

    expect([a.downloaded, b.downloaded].sort()).toEqual([false, true]);
    expect([...requests].sort()).toEqual(MANIFEST.files.map((f) => f.path).sort());
  });

  it("takes over a lock held by a pid that is not alive", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer(serveContents);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, ".download.lock"), String(await deadPid()));

    const result = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });

    expect(result.downloaded).toBe(true);
    expect(existsSync(join(dir, ".download.lock"))).toBe(false);
  });

  it("waits for a live holder and gives up with a clear error after lockTimeoutMs", async () => {
    const dir = await makeDir();
    const { baseUrl, requests } = await startServer(serveContents);
    await writeFile(join(dir, ".download.lock"), String(process.pid));

    await expect(
      ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST, lockTimeoutMs: 50 }),
    ).rejects.toThrow(/another .*download/i);
    expect(requests.length).toBe(0);
    // Someone else's lock must stay.
    expect(existsSync(join(dir, ".download.lock"))).toBe(true);
  });

  it("reports progress", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer(serveContents);
    const events: { file: string; receivedBytes: number; totalBytes: number }[] = [];

    await ensureModel(dir, { manifest: MANIFEST, baseUrl, onProgress: (e) => events.push(e), ...FAST });

    const last = events.filter((e) => e.file === "onnx/tiny.onnx").at(-1);
    expect(last).toEqual({ file: "onnx/tiny.onnx", receivedBytes: 5000, totalBytes: 5000 });
  });
});

describe("checkModelFiles", () => {
  const makeDir = useTempDirs();

  it("is 'missing' for an empty directory", async () => {
    expect(await checkModelFiles(await makeDir(), MANIFEST)).toBe("missing");
  });

  it("is 'missing' when a file has the wrong size", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer(serveContents);
    const { modelDir: target } = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    await writeFile(join(target, "onnx/tiny.onnx"), "short");

    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");
  });

  it("is 'missing' when verified.json does not match the manifest, or is not JSON", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer(serveContents);
    const { modelDir: target } = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    const verified = JSON.parse(await readFile(join(target, "verified.json"), "utf8")) as {
      revision: string;
      files: { path: string; sha256: string }[];
    };

    const badHash = { ...verified, files: [{ ...verified.files[0]!, sha256: "0".repeat(64) }, ...verified.files.slice(1)] };
    await writeFile(join(target, "verified.json"), JSON.stringify(badHash));
    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");

    await writeFile(join(target, "verified.json"), "not json");
    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");

    await writeFile(join(target, "verified.json"), JSON.stringify({ ...verified, revision: "f".repeat(40) }));
    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");
  });

  it("is 'missing' when verified.json is absent", async () => {
    const dir = await makeDir();
    const { baseUrl } = await startServer(serveContents);
    const { modelDir: target } = await ensureModel(dir, { manifest: MANIFEST, baseUrl, ...FAST });
    await (await import("node:fs/promises")).rm(join(target, "verified.json"));

    expect(await checkModelFiles(dir, MANIFEST)).toBe("missing");
  });
});
