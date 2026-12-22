import { describe, expect, it } from "vitest";
import { createSessionInjections } from "../../src/daemon/session-injections.ts";

const HOUR = 3_600_000;

describe("session injections", () => {
  it("adds to and resets a session's ids", () => {
    const injections = createSessionInjections();
    expect([...injections.get("s-1")]).toEqual([]);
    injections.add("s-1", ["a"]);
    injections.add("s-1", ["b"]);
    expect([...injections.get("s-1")]).toEqual(["a", "b"]);
    expect([...injections.get("s-2")]).toEqual([]);
    injections.reset("s-1", ["c"]);
    expect([...injections.get("s-1")]).toEqual(["c"]);
  });

  it("never changes a set a caller already holds", () => {
    const injections = createSessionInjections();
    injections.add("s-1", ["a"]);
    const held = injections.get("s-1");
    injections.add("s-1", ["b"]);
    expect([...held]).toEqual(["a"]);
  });

  it("evicts the session written longest ago past maxSessions", () => {
    const injections = createSessionInjections({ maxSessions: 2 });
    injections.add("s-1", ["a"]);
    injections.add("s-2", ["b"]);
    injections.add("s-1", ["c"]); // s-2 is now the oldest write
    injections.add("s-3", ["d"]);
    expect([...injections.get("s-1")]).toEqual(["a", "c"]);
    expect([...injections.get("s-2")]).toEqual([]);
    expect([...injections.get("s-3")]).toEqual(["d"]);
  });

  it("forgets a session ttlMs after its last write", () => {
    let now = 0;
    const injections = createSessionInjections({ now: () => now });
    injections.add("s-1", ["a"]);
    now = 11 * HOUR;
    injections.add("s-1", ["b"]);
    now = 22 * HOUR;
    expect([...injections.get("s-1")]).toEqual(["a", "b"]);
    now = 23 * HOUR;
    expect([...injections.get("s-1")]).toEqual([]);
    injections.add("s-1", ["c"]); // an expired session starts over
    expect([...injections.get("s-1")]).toEqual(["c"]);
  });
});
