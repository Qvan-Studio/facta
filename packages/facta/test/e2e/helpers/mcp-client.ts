import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";

/* The memory tools through the real shim, `facta mcp`. A reply means the op is committed in the home's database. */

const noWarnings = z.array(z.string()).length(0); // keyword_only, vector_deferred: the model did not work
const RememberSchema = z.looseObject({ id: z.string(), action: z.string(), scope: z.string(), warnings: noWarnings });
const RecallSchema = z.looseObject({
  memories: z.array(z.looseObject({ id: z.string(), scope: z.string(), text: z.string(), pinned: z.boolean() })),
  warnings: noWarnings,
});
const UpdateSchema = z.looseObject({ id: z.string(), revisedId: z.string(), warnings: noWarnings });
const ForgetSchema = z.looseObject({ status: z.string() });
const PinSchema = z.looseObject({ changed: z.boolean() });
const HistorySchema = z.looseObject({ versions: z.array(z.looseObject({ id: z.string(), status: z.string() })) });

const RECALL_LIMIT = 20;

export type Recalled = z.infer<typeof RecallSchema>["memories"][number];

export interface McpClient {
  /** The id of the new memory. */
  remember(text: string, o: { readonly scope: "repo" | "global"; readonly tags?: readonly string[] }): Promise<{ id: string; scope: string }>;
  recall(query: string): Promise<Recalled[]>;
  /** The ids of the new version and of the one it replaced. */
  update(id: string, text: string): Promise<{ id: string; revisedId: string }>;
  forget(id: string): Promise<void>;
  pin(id: string): Promise<void>;
  /** The ids of the versions that are heads. */
  liveVersions(id: string): Promise<string[]>;
  close(): Promise<void>;
}

export async function connectMcp(o: { readonly launcher: string; readonly env: Record<string, string>; readonly cwd: string }): Promise<McpClient> {
  const transport = new StdioClientTransport({ command: o.launcher, args: ["mcp", "--agent", "e2e"], env: o.env, cwd: o.cwd, stderr: "ignore" });
  const client = new Client({ name: "facta-sync-e2e", version: "0.0.0" });
  await client.connect(transport);

  async function call<S extends z.ZodType>(name: string, args: Record<string, unknown>, schema: S): Promise<z.output<S>> {
    const reply = await client.callTool({ name, arguments: args });
    if (reply.isError === true) throw new Error(`${name} failed: ${JSON.stringify(reply.content)}`);
    return schema.parse(reply.structuredContent);
  }
  const expectThat = (holds: boolean, message: string): void => {
    if (!holds) throw new Error(message);
  };

  return {
    async remember(text, { scope, tags = [] }) {
      const saved = await call("remember", { text, scope, tags }, RememberSchema);
      expectThat(saved.action === "created", "remember merged two of the test's memories: make their texts differ more");
      return { id: saved.id, scope: saved.scope };
    },
    recall: async (query) => (await call("recall", { query, limit: RECALL_LIMIT }, RecallSchema)).memories,
    update: async (id, text) => call("update", { id, text }, UpdateSchema),
    async forget(id) {
      expectThat((await call("forget", { id }, ForgetSchema)).status === "forgotten", "the memory was already forgotten");
    },
    async pin(id) {
      expectThat((await call("pin", { id }, PinSchema)).changed, "the memory was already pinned");
    },
    async liveVersions(id) {
      const { versions } = await call("history", { id }, HistorySchema);
      return versions.filter(({ status }) => status === "live").map((version) => version.id);
    },
    close: () => client.close(),
  };
}
