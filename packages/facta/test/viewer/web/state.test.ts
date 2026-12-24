import { describe, expect, it } from "vitest";
import { backPage, firstPage, forwardPage, launchCode, parseRoute, routeHash } from "../../../src/viewer/web/state.ts";

describe("launchCode", () => {
  it("reads the code from the fragment", () => {
    expect(launchCode("#code=abc_-9")).toBe("abc_-9");
  });

  it.each(["", "#/", "#/memory/x", "#code="])("finds none in %j", (hash) => {
    expect(launchCode(hash)).toBeNull();
  });
});

describe("routes", () => {
  it.each([
    [{ view: "memories", scope: null } as const],
    [{ view: "memories", scope: "repo:acme/widgets" } as const],
    [{ view: "memory", id: "0190a000-0000-7000-8000-000000000001" } as const],
  ])("round-trips %j", (route) => {
    expect(parseRoute(routeHash(route))).toEqual(route);
  });

  it.each(["", "#/nothing", "#/scope/%", "#/memory/"])("falls back to every memory for %j", (hash) => {
    expect(parseRoute(hash)).toEqual({ view: "memories", scope: null });
  });
});

describe("pages", () => {
  it("goes forward by cursor and back again without mutating", () => {
    const one = firstPage();
    const two = forwardPage(one, "c1");
    const three = forwardPage(two, "c2");
    expect([one.cursor, two.cursor, three.cursor]).toEqual([null, "c1", "c2"]);
    expect(backPage(three)).toEqual(two);
    expect(backPage(backPage(three))).toEqual(one);
    expect(backPage(one)).toEqual(one);
  });
});
