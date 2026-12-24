import { describe, expect, it } from "vitest";
import { METHODS } from "../../src/ipc/methods.ts";
import { TOOLS } from "../../src/mcp/tools.ts";

/** Tool-only inputs: `cwd` becomes ctx.cwd and `userRequested` becomes `source`. */
const SHIM_ONLY = new Set(["cwd", "userRequested"]);

const SAMPLES: Record<string, Record<string, unknown>> = {
  remember: { text: "Use pnpm in this repo", scope: "repo", kind: "convention", tags: ["tooling"], userRequested: true, cwd: "/work/widgets" },
  recall: { query: "package manager", limit: 5, scope: "all", cwd: "/work/widgets" },
  update: { id: "01939c4e-7a2b-7000-8000-000000000001", text: "Use pnpm", kind: "convention", tags: ["tooling"], userRequested: true },
  forget: { id: "01939c4e-7a2b-7000-8000-000000000001" },
  pin: { id: "01939c4e-7a2b-7000-8000-000000000001", pinned: true },
  context: { cwd: "/work/widgets" },
  history: { id: "01939c4e-7a2b-7000-8000-000000000001" },
};

describe("tool input schemas mirror the socket method params", () => {
  it("has a sample for every tool", () => {
    expect(TOOLS.map((tool) => tool.name).sort()).toEqual(Object.keys(SAMPLES).sort());
  });

  it.each(TOOLS.map((tool) => [tool.name, tool] as const))("%s: every input field exists in the method params", (_name, tool) => {
    const methodKeys = Object.keys(METHODS[tool.method].params.shape);
    for (const key of Object.keys(tool.inputSchema.shape)) {
      if (!SHIM_ONLY.has(key)) expect(methodKeys, `${tool.name}.${key}`).toContain(key);
    }
  });

  it.each(TOOLS.map((tool) => [tool.name, tool] as const))("%s: a sample input parses as the method's params with ctx added", (_name, tool) => {
    const sample = tool.inputSchema.parse(SAMPLES[tool.name]);
    const params = tool.params(sample, { cwd: "/work/widgets", agent: "test" });
    expect(METHODS[tool.method].params.safeParse(params).success).toBe(true);
  });
});
