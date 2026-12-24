import { SnapshotUploadHeadSchema } from "@qvan-studio/facta-protocol";
import type { SignedRoute } from "../http/router.ts";
import type { RelayContext } from "../services/context.ts";
import { latestSnapshots, openSnapshot, putSnapshot } from "../services/snapshot-service.ts";
import { parseJson } from "./parse.ts";

const BASE = "/v1/groups/:g/snapshots";

const device = { group: true, signer: "device", maxBody: 0 } as const;

export const snapshotRoutes = (context: RelayContext): SignedRoute[] => [
  {
    method: "PUT",
    pattern: `${BASE}/:id`,
    auth: { ...device, maxBody: context.maxSnapshotBytes, checkSignerFirst: true },
    async handle({ signer, params, body }) {
      const head = parseJson(SnapshotUploadHeadSchema, body);
      await putSnapshot(context, { group: params.g ?? "", id: params.id ?? "", signer, head, bytes: body });
      return { status: 201, json: {} };
    },
  },
  {
    method: "GET",
    pattern: `${BASE}/latest`, // before :id, which would otherwise take "latest"
    auth: device,
    async handle({ params }) {
      return { status: 200, json: latestSnapshots(context.db, params.g ?? "") };
    },
  },
  {
    method: "GET",
    pattern: `${BASE}/:id`,
    auth: device,
    async handle({ params }) {
      return { status: 200, ...(await openSnapshot(context, { group: params.g ?? "", id: params.id ?? "" })) };
    },
  },
];
