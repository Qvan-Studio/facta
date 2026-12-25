import { CreateGroupRequestSchema } from "@qvan-studio/facta-protocol";
import type { SignedRoute } from "../http/router.ts";
import type { RelayContext } from "../services/context.ts";
import { createGroup } from "../services/group-service.ts";
import { MAX_JSON_BYTES } from "./limits.ts";
import { parseJson } from "./parse.ts";

const CREATE_TOKEN_HEADER = "facta-create-token";

export const groupRoutes = (context: RelayContext): SignedRoute[] => [
  {
    method: "POST",
    pattern: "/v1/groups",
    auth: { group: false, signer: "any", maxBody: MAX_JSON_BYTES },
    async handle({ signer, headers, body }) {
      const request = parseJson(CreateGroupRequestSchema, body);
      const token = headers[CREATE_TOKEN_HEADER];
      const createToken = typeof token === "string" ? token : undefined;
      return { status: 201, json: createGroup(context, { signer, createToken, request }) };
    },
  },
];
