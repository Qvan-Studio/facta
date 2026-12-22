import { describe, expect, it } from "vitest";
import { promptRecall, PROMPT_CONTEXT_TITLE } from "../../src/app/index.ts";
import { PROMPT_CONTEXT_MAX_CHARS, MAX_PROMPT_UNITS } from "../../src/app/limits.ts";
import { CONTEXT_BUDGET_CHARS } from "../../src/core/context-format.ts";
import { PROMPT_SEND_MAX_CHARS } from "../../src/ipc/hook-api.ts";
import { failingEmbedder } from "../contract/memory-service/harness.ts";
import { CTX, SCOPE, makeService } from "./support.ts";

/** Claude Code caps each additionalContext string; longer text never reaches the model whole. */
const CLAUDE_CONTEXT_CAP = 10_000;
const PROMPT = "alpha beta gamma delta";

async function seeded(...texts: readonly string[]) {
  const made = makeService();
  const ids = [];
  for (const text of texts) ids.push((await made.service.remember(CTX, { text, scope: SCOPE, source: "agent" })).id);
  return { ...made, ids };
}

const opCount = async (deps: Awaited<ReturnType<typeof seeded>>["deps"]): Promise<number> =>
  (await deps.store.ops.since({}, 1000)).ops.length;

describe("promptRecall", () => {
  it("selects a memory with the prompt's text, under the prompt title", async () => {
    const { deps, ids } = await seeded(PROMPT);
    const result = await promptRecall(deps, { prompt: PROMPT, currentScope: SCOPE });
    expect(result.ids).toEqual(ids);
    expect(result.text?.startsWith(`## ${PROMPT_CONTEXT_TITLE}\n`)).toBe(true);
    expect(result.text).toContain(PROMPT);
  });

  it("selects nothing for an unrelated prompt", async () => {
    const { deps } = await seeded(PROMPT);
    expect(await promptRecall(deps, { prompt: "zulu yankee xray", currentScope: SCOPE })).toEqual({ ids: [], text: null });
  });

  it("does not search another repository's memories", async () => {
    const { deps } = await seeded(PROMPT);
    const result = await promptRecall(deps, { prompt: PROMPT, currentScope: "repo:acme/gadgets" });
    expect(result).toEqual({ ids: [], text: null });
  });

  it("drops an excluded id after selection, without letting a lower candidate in", async () => {
    // The second memory shares 3 of 4 words: above the floor on its own, far below the first.
    const { deps, ids } = await seeded(PROMPT, "alpha beta gamma epsilon");
    const result = await promptRecall(deps, { prompt: PROMPT, currentScope: SCOPE, exclude: [ids[0] as string] });
    expect(result).toEqual({ ids: [], text: null });
  });

  it("returns nothing when the embedder fails", async () => {
    const { deps } = await seeded(PROMPT);
    const result = await promptRecall({ ...deps, embedder: failingEmbedder() }, { prompt: PROMPT, currentScope: SCOPE });
    expect(result).toEqual({ ids: [], text: null });
  });

  it("writes nothing", async () => {
    const { deps, ids } = await seeded(PROMPT);
    const before = await opCount(deps);
    await promptRecall(deps, { prompt: PROMPT, currentScope: SCOPE });
    expect(await opCount(deps)).toBe(before);
    expect((await deps.store.usage.usage(ids)).get(ids[0] as never)?.lastSurfacedAt ?? null).toBeNull();
  });

  it("rejects unknown fields and an oversize prompt without echoing it", async () => {
    const { deps } = await seeded();
    await expect(promptRecall(deps, { prompt: "x", currentScope: null, extra: 1 } as never)).rejects.toMatchObject({
      code: "invalid_input",
    });
    const long = "secretmarker".repeat(1000);
    await expect(promptRecall(deps, { prompt: long, currentScope: null })).rejects.toMatchObject({
      field: "prompt",
      message: expect.not.stringContaining("secretmarker") as string,
    });
  });

  it("keeps both context budgets under Claude Code's cap, and the text within its own", async () => {
    expect(CONTEXT_BUDGET_CHARS).toBeLessThan(CLAUDE_CONTEXT_CAP);
    expect(PROMPT_CONTEXT_MAX_CHARS).toBeLessThan(CLAUDE_CONTEXT_CAP);
    expect(MAX_PROMPT_UNITS).toBe(PROMPT_SEND_MAX_CHARS);
    const { deps } = await seeded(`${PROMPT} ${"z".repeat(4000)}`);
    const result = await promptRecall(deps, { prompt: `${PROMPT} ${"z".repeat(4000)}`, currentScope: SCOPE });
    expect(result.ids).toHaveLength(1);
    expect(result.text?.length).toBeLessThanOrEqual(PROMPT_CONTEXT_MAX_CHARS);
  });
});
