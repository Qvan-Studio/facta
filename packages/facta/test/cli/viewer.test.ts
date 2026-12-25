import { describe, expect, it } from "vitest";
import { runViewer, type ViewerIo } from "../../src/cli/commands/viewer.ts";
import { METHODS } from "../../src/ipc/methods.ts";

const URL = `http://127.0.0.1:4711/viewer#code=${"a".repeat(43)}`;

function io(over: Partial<ViewerIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const opened: string[] = [];
  const methods: string[] = [];
  let closed = 0;
  const value: ViewerIo = {
    connect: () =>
      Promise.resolve({
        call: (method: string) => {
          methods.push(method);
          return Promise.resolve({ url: URL, expiresAt: "2026-01-01T00:01:00.000Z" });
        },
        close: () => void (closed += 1),
      }),
    open: (url) => {
      opened.push(url);
      return Promise.resolve(true);
    },
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    ...over,
  };
  return { value, out, err, opened, methods, closed: () => closed };
}

describe("facta viewer", () => {
  it("asks for a launch code, prints the URL and opens it", async () => {
    const t = io();
    expect(await runViewer([], t.value)).toBe(0);
    expect(t.methods).toEqual(["viewer.launchCode"]);
    expect(t.out).toEqual([`Opening ${URL}`]);
    expect(t.opened).toEqual([URL]);
    expect(t.closed()).toBe(1);
  });

  it("only prints with --no-open", async () => {
    const t = io();
    expect(await runViewer(["--no-open"], t.value)).toBe(0);
    expect(t.out).toEqual([`Opening ${URL}`]);
    expect(t.opened).toEqual([]);
  });

  it("asks the user to open the URL when the opener fails, and still exits 0", async () => {
    const t = io({ open: () => Promise.resolve(false) });
    expect(await runViewer([], t.value)).toBe(0);
    expect(t.out).toContain("Open the URL above in your browser.");
  });

  it("exits 1 when no daemon is running, without opening anything", async () => {
    const t = io({ connect: () => Promise.resolve(null) });
    expect(await runViewer([], t.value)).toBe(1);
    expect(t.err).toEqual(["Facta daemon is not running. Start an agent tool or run: facta status"]);
    expect(t.opened).toEqual([]);
  });

  it("exits 1 and closes the connection when the daemon refuses", async () => {
    let closed = 0;
    const t = io({
      connect: () => Promise.resolve({ call: () => Promise.reject(new Error("Method not found")), close: () => void (closed += 1) }),
    });
    expect(await runViewer([], t.value)).toBe(1);
    expect(t.err).toEqual(["facta viewer: Method not found"]);
    expect(closed).toBe(1);
  });

  it("exits 2 on an unknown option", async () => {
    const t = io();
    expect(await runViewer(["--nope"], t.value)).toBe(2);
    expect(t.opened).toEqual([]);
  });

  // The URL is handed to the platform opener, so the client accepts only the daemon's own shape.
  it.each([
    "https://evil.example/viewer#code=x",
    `http://localhost:4711/viewer#code=${"a".repeat(43)}`,
    "file:///etc/hosts",
  ])("refuses the URL %s from the daemon", (url) => {
    expect(METHODS["viewer.launchCode"].result.safeParse({ url, expiresAt: "2026-01-01T00:01:00.000Z" }).success).toBe(false);
    expect(METHODS["viewer.launchCode"].result.safeParse({ url: URL, expiresAt: "2026-01-01T00:01:00.000Z" }).success).toBe(true);
  });
});
