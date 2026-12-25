import { RecoveryLookupRequestSchema } from "@qvan-studio/facta-protocol";
import type { SignedRoute } from "../http/router.ts";
import type { RelayContext } from "../services/context.ts";
import { groupsForRecoveryKey } from "../services/recovery-service.ts";
import { MAX_JSON_BYTES } from "./limits.ts";
import { parseJson } from "./parse.ts";

export const recoveryRoutes = (context: RelayContext): SignedRoute[] => [
  {
    method: "POST",
    pattern: "/v1/recovery/lookup",
    auth: { group: false, signer: "recovery", maxBody: MAX_JSON_BYTES },
    async handle({ signer, body }) {
      parseJson(RecoveryLookupRequestSchema, body);
      return { status: 200, json: { syncGroupIds: groupsForRecoveryKey(context.db, signer) } };
    },
  },
];
