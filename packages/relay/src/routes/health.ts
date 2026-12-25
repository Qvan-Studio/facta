/* Liveness for a container healthcheck. It says nothing about the relay's groups or contents. */
import { WIRE_PROTOCOL_VERSION } from "@qvan-studio/facta-protocol";
import type { OpenRoute } from "../http/router.ts";

export const healthRoutes = (): OpenRoute[] => [
  {
    method: "GET",
    pattern: "/healthz",
    maxBody: 0,
    async handle() {
      return { status: 200, json: { ok: true, protocolVersion: WIRE_PROTOCOL_VERSION } };
    },
  },
];
