import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { readAll, writeAll } from "../../src/hook/stdio.ts";

const live = (): AbortSignal => new AbortController().signal;

describe("readAll", () => {
  it("decodes once, so a character split across chunks survives", async () => {
    const stream = new PassThrough();
    const read = readAll(stream, 100, live());
    const bytes = Buffer.from("héllo", "utf8");
    stream.write(bytes.subarray(0, 2)); // ends in the middle of "é"
    stream.end(bytes.subarray(2));
    expect(await read).toBe("héllo");
  });

  it("rejects past the byte limit", async () => {
    const stream = new PassThrough();
    const read = readAll(stream, 4, live());
    stream.end("12345");
    await expect(read).rejects.toThrow("too large");
    expect(stream.destroyed).toBe(true);
  });

  it("rejects and destroys the stream on abort", async () => {
    const stream = new PassThrough();
    const controller = new AbortController();
    const read = readAll(stream, 4, controller.signal);
    controller.abort();
    await expect(read).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
  });
});

describe("writeAll", () => {
  it("resolves only once the write has flushed", async () => {
    let flush: () => void = () => undefined;
    const stream = new Writable({ write: (_chunk, _encoding, done) => void (flush = done) });
    let settled = false;
    const written = writeAll(stream, "x").then(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    flush();
    await written;
    expect(settled).toBe(true);
  });

  it("resolves on a stream error such as EPIPE", async () => {
    const stream = new Writable({
      write: (_chunk, _encoding, done) => done(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
    });
    await writeAll(stream, "x");
    // The error event that follows has a listener, or it would surface as an uncaught exception.
    await new Promise((resolve) => setImmediate(resolve));
    expect(stream.listenerCount("error")).toBeGreaterThan(0);
  });
});
