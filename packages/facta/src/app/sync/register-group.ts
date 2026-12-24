import type { SealedOp } from "../../core/ports/index.ts";
import type { SyncDeps } from "./types.ts";

/*
 * Registers the group from the bootstrap the key file holds. That stays until the last step, so a
 * crash anywhere just runs again. The recovery phrase is never asked for or read.
 */

function envelopeOf({ header, structure, content }: SealedOp) {
  return { header, structureCiphertext: structure, contentCiphertext: content };
}

export async function registerGroup(deps: SyncDeps): Promise<"registered" | "already-registered"> {
  const bootstrap = deps.crypto.pendingBootstrap();
  if (bootstrap === null) return "already-registered";
  const { genesis, ops } = bootstrap;
  // `exists` is a registration that crashed after this call: carry on.
  await deps.transport.createGroup({ genesis, headers: ops.map((op) => op.header) });
  const ids = ops.map((op) => op.header.opId);
  await deps.store.transact((tx) => {
    for (const op of ops) tx.sync.saveEnvelope(op.header.opId, envelopeOf(op));
    tx.sync.setPushState(ids, "headers-pushed");
  });
  for (const { header, structure, content } of ops) {
    await deps.transport.putBody(header.opId, "structure", structure);
    await deps.transport.putBody(header.opId, "content", content);
  }
  await deps.store.transact((tx) => {
    tx.sync.setPushState(ids, "complete");
    for (const id of ids) tx.sync.dropContentCiphertext(id);
  });
  await deps.crypto.clearBootstrap();
  return "registered";
}
