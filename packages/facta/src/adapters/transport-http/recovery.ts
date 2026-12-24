import { RecoveryLookupResponseSchema } from "@qvan-studio/facta-protocol";
import { TransportError, type RequestSigner } from "../../core/ports/index.ts";
import { relayError } from "./errors.ts";
import { signedRequest, type RequestOptions } from "./request.ts";

/* The one request that names no group: which groups a recovery key belongs to. */

const PATH = "/v1/recovery/lookup";
const MAX_REPLY_BYTES = 16 * 1024; // at most 100 group ids

function parsed(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

/** `options` with requests signed by `signer`. */
export const signedBy = <T extends Pick<RequestOptions, "deviceId" | "sign">>(options: T, signer: RequestSigner): T => ({
  ...options,
  deviceId: signer.publicKey,
  sign: (message: Uint8Array) => signer.sign(message),
});

/** [] when the relay does not know the key: it answers that like any other unknown signer, with 401. */
export async function lookupGroups(options: RequestOptions, signer: RequestSigner): Promise<readonly string[]> {
  const body = new TextEncoder().encode("{}");
  const input = { method: "POST", path: PATH, body, maxBytes: MAX_REPLY_BYTES } as const;
  const reply = await signedRequest(signedBy(options, signer), input);
  if (reply.status !== 200) {
    const error = relayError(reply, options.nowMs());
    if (error.kind === "unauthorized" && error.clockOff !== true) return [];
    throw error;
  }
  const answer = RecoveryLookupResponseSchema.safeParse(parsed(reply.bytes));
  if (!answer.success) throw new TransportError("bad-response", "the relay's answer does not match the protocol", reply.status);
  return answer.data.syncGroupIds;
}
