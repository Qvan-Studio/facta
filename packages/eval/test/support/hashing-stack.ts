import { createEvalStack, type EvalStack } from "@qvan-studio/facta/eval";
import { createHashingEmbedder } from "../../src/bench/embedders/hashing.ts";
import type { OpenEvalStack } from "../../src/shared/temp-stack.ts";

/** The real SQLite stack with hashing bag-of-words vectors standing in for the model. */
export const openHashingStack: OpenEvalStack = async (dbPath): Promise<EvalStack> => {
  const embedder = createHashingEmbedder();
  const stack = await createEvalStack({
    dbPath,
    embedder: { kind: "given", fingerprint: "test-hashing|768", dimensions: embedder.dims },
  });
  const embed = async (texts: readonly string[]) => [...(await embedder.embed(texts))];
  const vectorOf = async (text: string) => (await embed([text]))[0]!;
  return {
    ...stack,
    embed,
    bulkRemember: async (items) => {
      const vectors = await embed(items.map((item) => item.text));
      return stack.bulkRemember(items.map((item, i) => ({ ...item, vector: vectors[i]! })));
    },
    search: async (input) => stack.search({ ...input, vector: input.vector ?? (await vectorOf(input.text)) }),
  };
};
