import type { RouteRequest, SignedRoute } from "../http/router.ts";
import { openBody, putBody } from "../services/body-service.ts";
import type { RelayContext } from "../services/context.ts";

const PATTERN = "/v1/groups/:g/bodies/:opId/:part";

/** The shapes were checked by the auth pipeline. */
const nameOf = ({ params }: RouteRequest) => ({
  group: params.g ?? "",
  opId: params.opId ?? "",
  part: params.part === "structure" ? ("structure" as const) : ("content" as const),
});

export const bodyRoutes = (context: RelayContext): SignedRoute[] => [
  {
    method: "PUT",
    pattern: PATTERN,
    auth: { group: true, signer: "device-or-recovery", maxBody: context.maxBodyBytes },
    async handle(request) {
      return { status: 200, json: await putBody(context, nameOf(request), request.body) };
    },
  },
  {
    method: "GET",
    pattern: PATTERN,
    auth: { group: true, signer: "device-or-recovery", maxBody: 0 },
    async handle(request) {
      return { status: 200, ...(await openBody(context, nameOf(request))) };
    },
  },
];
