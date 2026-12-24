import { describe } from "vitest";
import type { MakeStore } from "./harness.ts";
import { atomicityContract } from "./store/atomicity.ts";
import { materializeContract } from "./store/materialize.ts";
import { opLogContract } from "./store/op-log.ts";
import { pruneReadsContract } from "./store/prune-reads.ts";
import { readsContract } from "./store/reads.ts";
import { searchContract } from "./store/search.ts";
import { snapshotStoreContract } from "./store/snapshot.ts";
import { retentionStoreContract } from "./store/sync-retention.ts";
import { syncStoreContract } from "./store/sync.ts";
import { usageVectorsContract } from "./store/usage-vectors.ts";

/**
 * Every Store adapter must pass this. It is written against the port only: it never imports an
 * adapter, never assumes BM25 scores beyond match / no match, and never relies on insertion order.
 */
export function runStoreContract(makeStore: MakeStore): void {
  describe("Store contract", () => {
    atomicityContract(makeStore);
    opLogContract(makeStore);
    materializeContract(makeStore);
    readsContract(makeStore);
    pruneReadsContract(makeStore);
    searchContract(makeStore);
    usageVectorsContract(makeStore);
    retentionStoreContract(makeStore);
    syncStoreContract(makeStore);
    snapshotStoreContract(makeStore);
  });
}
