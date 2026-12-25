import { z } from "zod";
import { headsSchema, syncStatusSchema } from "../core/sync/status-schema.ts";
import { ExtractionStatusSchema, MemoryCountsSchema } from "../ipc/methods.ts";

/* What `facta status --json` prints. */

export const AgentStateSchema = z.enum(["registered", "outdated", "not registered", "not installed", "unknown"]);
export type AgentState = z.infer<typeof AgentStateSchema>;

const DaemonSchema = z.strictObject({
  /** `other_version`: it answered in a shape this CLI does not know, so the fields come from daemon.json. */
  state: z.enum(["running", "not_running", "other_version", "unresponsive"]),
  pid: z.number().int().positive().nullable(),
  httpPort: z.number().int().nullable(),
  daemonVersion: z.string().nullable(),
  protocolVersion: z.string().nullable(),
  startedAt: z.string().nullable(),
  embedBacklog: z.number().int().nonnegative().nullable(),
  log: z.string(),
  /** Why it is unresponsive. */
  problem: z.string().optional(),
});

const ServiceSchema = z.strictObject({
  /** `none`: this platform has no service manager Facta knows. */
  kind: z.enum(["launchd", "systemd", "schtasks", "none"]),
  state: z.enum(["running", "stopped", "not-installed", "unavailable"]),
  definitionPath: z.string().nullable(),
});

export const StatusReportJson = z.strictObject({
  cliVersion: z.string(),
  home: z.string(),
  setUp: z.boolean(),
  daemon: DaemonSchema,
  install: z.strictObject({
    current: z.string().nullable(),
    versions: z.array(z.string()),
    nodePath: z.string().nullable(),
    nodePathExists: z.boolean().nullable(),
  }),
  memories: MemoryCountsSchema.nullable(),
  agents: z.strictObject({
    claudeCode: z.strictObject({ mcp: AgentStateSchema, hooks: AgentStateSchema }),
    codex: z.strictObject({ mcp: AgentStateSchema }),
  }),
  service: ServiceSchema,
  extraction: ExtractionStatusSchema.optional(),
  /** Both come from a running daemon: nothing here opens the database. */
  sync: syncStatusSchema.optional(),
  heads: headsSchema.optional(),
  /** Why a running daemon gave no sync section. */
  syncProblem: z.string().optional(),
});
export type StatusReport = z.infer<typeof StatusReportJson>;
