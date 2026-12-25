import { DeleteBodiesRequestSchema } from "@qvan-studio/facta-protocol";
import type { SignedRoute } from "../http/router.ts";
import { deleteBodies } from "../services/body-service.ts";
import type { RelayContext } from "../services/context.ts";
import { MAX_JSON_BYTES } from "./limits.ts";
import { parseJson } from "./parse.ts";

export const deleteRoutes = (context: RelayContext): SignedRoute[] => [
  {
    method: "POST",
    pattern: "/v1/groups/:g/bodies/delete",
    auth: { group: true, signer: "device", maxBody: MAX_JSON_BYTES },
    async handle({ params, body }) {
      const { opIds } = parseJson(DeleteBodiesRequestSchema, body);
      return { status: 200, json: await deleteBodies(context, params.g ?? "", opIds) };
    },
  },
];
