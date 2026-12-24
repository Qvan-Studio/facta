import { HeadersQuerySchema, PushHeadersRequestSchema } from "@qvan-studio/facta-protocol";
import type { SignedRoute } from "../http/router.ts";
import type { RelayContext } from "../services/context.ts";
import { pushHeaders, queryHeaders } from "../services/header-service.ts";
import { MAX_JSON_BYTES, MAX_PUSH_BYTES } from "./limits.ts";
import { parseJson } from "./parse.ts";

export const headerRoutes = (context: RelayContext): SignedRoute[] => [
  {
    method: "POST",
    pattern: "/v1/groups/:g/headers",
    auth: { group: true, signer: "device-or-recovery", maxBody: MAX_PUSH_BYTES },
    async handle({ signer, params, body }) {
      const { headers } = parseJson(PushHeadersRequestSchema, body);
      return { status: 200, json: pushHeaders(context, { group: params.g ?? "", signer, headers }) };
    },
  },
  {
    method: "POST",
    pattern: "/v1/groups/:g/headers/query",
    auth: { group: true, signer: "device-or-recovery", maxBody: MAX_JSON_BYTES },
    async handle({ params, body }) {
      const query = parseJson(HeadersQuerySchema, body);
      return { status: 200, json: queryHeaders(context.db, params.g ?? "", query) };
    },
  },
];
