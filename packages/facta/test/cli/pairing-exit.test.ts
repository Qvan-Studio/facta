import { describe, expect, it } from "vitest";
import { exitFor } from "../../src/cli/pairing-exit.ts";

const run = (result: Parameters<typeof exitFor>[1]) => {
  const out: string[] = [];
  const err: string[] = [];
  const code = exitFor({ out: (line) => void out.push(line), err: (line) => void err.push(line) }, result, "Joined. In the group.");
  return { code, out, err };
};

describe("how pair and join end", () => {
  it("exits 0 and says it joined only when it did", () => {
    expect(run({ status: "paired", deviceId: "d" })).toEqual({ code: 0, out: ["Joined. In the group."], err: [] });
  });

  it("gives an unchecked join its own exit code, and does not say it is in the group", () => {
    const { code, out, err } = run({ status: "unchecked", deviceId: "d" });

    expect(code).toBe(3);
    expect(out).toEqual([]);
    expect(err.join()).toContain("not checked");
    expect(err.join()).not.toContain("in the sync group");
  });
});
