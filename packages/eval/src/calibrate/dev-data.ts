import type { Candidate, EvalStack, MemoryScope } from "@qvan-studio/facta/eval";
import type { EvalDataset, EvalQuery } from "../backend.ts";
import { fitToContentLimit, loadMemories } from "../backends/facta.ts";

export interface DevQuery {
  readonly query: EvalQuery;
  readonly vector: Float32Array;
  readonly candidates: readonly Candidate[];
  readonly relevant: ReadonlySet<string>; // version ids in the store
}

export interface DevData {
  readonly queries: readonly DevQuery[];
  readonly evalIdOf: ReadonlyMap<string, string>; // version id -> evalId
  readonly versionTexts: ReadonlyMap<string, string>; // relevant versions only, as stored
}

export const scopesOf = (query: EvalQuery): readonly MemoryScope[] => query.scopes as readonly MemoryScope[];

export async function embedOne(stack: EvalStack, text: string): Promise<Float32Array> {
  const [vector] = await stack.embed([text]);
  if (vector === undefined) throw new Error("The embedder returned no vector");
  return vector;
}

async function devQuery(stack: EvalStack, query: EvalQuery, idOf: ReadonlyMap<string, string>): Promise<DevQuery> {
  const vector = await embedOne(stack, query.text);
  const candidates = await stack.candidates({ text: query.text, vector, scopes: scopesOf(query) });
  const relevant = new Set(
    query.relevant.map((evalId) => {
      const id = idOf.get(evalId);
      if (id === undefined) throw new Error(`Relevant memory ${evalId} of query ${query.queryId} was not loaded`);
      return id;
    }),
  );
  return { query, vector, candidates, relevant };
}

/** Loads the memories once and reads, per dev query, everything the pure steps need. */
export async function loadDevData(stack: EvalStack, dataset: EvalDataset): Promise<DevData> {
  const idOf = await loadMemories(stack, dataset.memories);
  const queries: DevQuery[] = [];
  for (const query of dataset.queries) queries.push(await devQuery(stack, query, idOf));
  const wanted = new Set(dataset.queries.flatMap((q) => q.relevant));
  const relevant = dataset.memories.filter((m) => wanted.has(m.evalId));
  const texts = await fitToContentLimit(relevant.map((m) => m.text));
  return {
    queries,
    evalIdOf: new Map([...idOf].map(([evalId, id]) => [id, evalId] as const)),
    versionTexts: new Map(relevant.map((m, i) => [idOf.get(m.evalId)!, texts[i]!] as const)),
  };
}
