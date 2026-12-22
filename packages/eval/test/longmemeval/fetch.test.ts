import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureVerifiedFile, type DatasetFile } from "../../src/longmemeval/fetch.ts";

const payload = Buffer.from(JSON.stringify([{ note: "made-up payload" }]).repeat(50));
const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

let server: Server;
let requests = 0;
let respond: (res: import("node:http").ServerResponse) => void;
let dir: string;
let file: DatasetFile;

beforeEach(async () => {
  requests = 0;
  respond = (res) => res.end(payload);
  server = createServer((_req, res) => {
    requests += 1;
    respond(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  dir = await mkdtemp(join(tmpdir(), "facta-eval-fetch-"));
  file = { url: `http://127.0.0.1:${port}/data.json`, fileName: "data.json", bytes: payload.length, sha256: sha256(payload) };
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(dir, { recursive: true, force: true });
});

describe("ensureVerifiedFile", () => {
  it("downloads, verifies and returns the path; a second call makes no request", async () => {
    const path = await ensureVerifiedFile(file, dir);
    expect(path).toBe(join(dir, "data.json"));
    expect(await readFile(path)).toEqual(payload);
    expect(requests).toBe(1);
    expect(await ensureVerifiedFile(file, dir)).toBe(path);
    expect(requests).toBe(1);
  });

  it("creates the cache directory when it is missing", async () => {
    const nested = join(dir, "a", "b");
    expect(await ensureVerifiedFile(file, nested)).toBe(join(nested, "data.json"));
  });

  it("fails on a SHA-256 mismatch and leaves no file and no .partial", async () => {
    const bad = { ...file, sha256: "0".repeat(64) };
    await expect(ensureVerifiedFile(bad, dir)).rejects.toThrow(/sha-?256.*expected 0{64}/is);
    expect(await readdir(dir)).toEqual([]);
  });

  it("fails on a size mismatch and leaves nothing behind", async () => {
    await expect(ensureVerifiedFile({ ...file, bytes: payload.length + 1 }, dir)).rejects.toThrow(
      new RegExp(`expected ${payload.length + 1} bytes.*${payload.length}`, "s"),
    );
    expect(await readdir(dir)).toEqual([]);
  });

  it("fails on a truncated response and leaves nothing behind", async () => {
    respond = (res) => {
      res.writeHead(200, { "content-length": String(payload.length) });
      res.write(payload.subarray(0, 10));
      setTimeout(() => res.destroy(), 20);
    };
    await expect(ensureVerifiedFile(file, dir)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it("fails on an HTTP error status", async () => {
    respond = (res) => {
      res.writeHead(404);
      res.end("nope");
    };
    await expect(ensureVerifiedFile(file, dir)).rejects.toThrow(/404/);
    expect(await readdir(dir)).toEqual([]);
  });

  it("replaces a cached file whose hash is wrong", async () => {
    await writeFile(join(dir, "data.json"), "corrupt");
    const path = await ensureVerifiedFile(file, dir);
    expect(await readFile(path)).toEqual(payload);
    expect(requests).toBe(1);
  });
});
