import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type Api } from "../../../src/viewer/web/api.ts";
import { memoryView } from "../../../src/viewer/web/views/memory.ts";

/*
 * What the memory page draws when the memory has no text left. No browser runs here: `document`
 * is a stand-in with only what `dom.ts` calls, so this checks what is built, not how it looks.
 */

interface FakeNode {
  readonly tag: string;
  textContent: string;
  className: string;
  readonly children: (FakeNode | string)[];
  setAttribute(): void;
  addEventListener(type: string, listener: () => void): void;
  click(): void;
  append(...nodes: (FakeNode | string)[]): void;
  replaceChildren(...nodes: (FakeNode | string)[]): void;
}

function fakeNode(tag: string): FakeNode {
  const listeners: (() => void)[] = [];
  const children: (FakeNode | string)[] = [];
  return {
    tag,
    textContent: "",
    className: "",
    children,
    setAttribute: () => undefined,
    addEventListener: (_type, listener) => void listeners.push(listener),
    click: () => listeners.forEach((listener) => listener()),
    append: (...nodes) => void children.push(...nodes),
    replaceChildren: (...nodes) => void children.splice(0, children.length, ...nodes),
  };
}

const all = (node: FakeNode | string): FakeNode[] => (typeof node === "string" ? [] : [node, ...node.children.flatMap(all)]);
const texts = (node: FakeNode): string[] => all(node).map((n) => n.textContent).filter((text) => text !== "");
const buttons = (node: FakeNode): string[] => all(node).filter((n) => n.tag === "button").map((n) => n.textContent);

const version = { versionId: "v", opType: "remember/v1", at: "then", deviceId: "device-1", agent: null, sessionId: null, text: null, state: "forgotten" };

/** Answers by the last part of the path; anything not given is a 404. */
function apiWith(parts: Record<string, unknown>): Api {
  return {
    async get<T>(path: string): Promise<T> {
      const found = parts[path.split("/").at(-1) ?? ""];
      if (found instanceof Error) throw found;
      if (found === undefined) throw new ApiError(404, "not_found", "No such memory");
      return found as T;
    },
    post: async () => {
      throw new Error("nothing is posted here");
    },
  };
}

const draw = async (parts: Record<string, unknown>): Promise<FakeNode> =>
  (await memoryView(apiWith(parts), "m-1", { fail: () => undefined, refresh: () => undefined })) as unknown as FakeNode;

beforeEach(() => {
  vi.stubGlobal("document", { createElement: fakeNode });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a memory whose detail answers 404", () => {
  it("still shows its history and blame, with no pin or forget button", async () => {
    const view = await draw({ history: { versions: [version] }, blame: { ops: [] } });
    await vi.waitFor(() => expect(texts(view)).toContain("(content deleted)"));
    expect(buttons(view)).toEqual(["History", "Blame"]);
    expect(texts(view)).not.toContain("No such memory");
  });

  it("says there is no such memory when history and blame are 404 too", async () => {
    const view = await draw({});
    expect(texts(view)).toEqual(["No such memory"]);
    expect(buttons(view)).toEqual([]);
  });

  it("fails on any other error", async () => {
    await expect(draw({ history: new ApiError(500, "internal", "broken") })).rejects.toThrow("broken");
  });
});
