import { TransportError, type SealedOp, type Transport } from "../../core/ports/index.ts";
import { registeredOrigin, saveRegisteredOrigin } from "./relay-origin.ts";
import type { RegisterOptions, SyncDeps } from "./types.ts";

/*
 * Registers the group from the bootstrap the key file holds. That stays until the last step, so a
 * crash anywhere just runs again. The recovery phrase is never asked for or read.
 */

/** The relay answers 403 for a create token it refuses, and also when it is full. */
const NOT_CREATED =
  "The relay did not let this device create a sync group. It may need a create token (set FACTA_RELAY_CREATE_TOKEN " +
  "and run facta init --relay again), or it has no room for another group.";

type Request = Parameters<Transport["createGroup"]>[0];

async function createGroup(deps: SyncDeps, request: Request, { createToken }: RegisterOptions): Promise<void> {
  try {
    await deps.transport.createGroup(request, createToken);
  } catch (error) {
    if (!(error instanceof TransportError) || error.kind !== "forbidden") throw error;
    throw new TransportError("forbidden", NOT_CREATED, error.status);
  }
}

/** A group registered before its relay was stored: this one is stored only once it has answered. */
async function confirmOrigin(deps: SyncDeps): Promise<void> {
  if (deps.crypto.group() === null || (await registeredOrigin(deps.store)) !== undefined) return;
  // Signed by this device, so only a relay that has the group answers.
  await deps.transport.pullHeaders({}, 1);
  await saveRegisteredOrigin(deps.store, deps.relayOrigin);
}

function envelopeOf({ header, structure, content }: SealedOp) {
  return { header, structureCiphertext: structure, contentCiphertext: content };
}

export async function registerGroup(deps: SyncDeps, options: RegisterOptions = {}): Promise<"registered" | "already-registered"> {
  const bootstrap = deps.crypto.pendingBootstrap();
  if (bootstrap === null) {
    await confirmOrigin(deps);
    return "already-registered";
  }
  const { genesis, ops } = bootstrap;
  // `exists` is a registration that crashed after this call: carry on.
  await createGroup(deps, { genesis, headers: ops.map((op) => op.header) }, options);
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
  await saveRegisteredOrigin(deps.store, deps.relayOrigin);
  await deps.crypto.clearBootstrap();
  return "registered";
}
