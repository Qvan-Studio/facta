import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { FactaPaths } from "./paths.ts";

/** A loose object on purpose: an older daemon must not reject a config.json a newer `init` wrote. */
export const FactaConfigSchema = z.looseObject({
  daemon: z.object({ httpPort: z.number().int().min(0).max(65535).default(0) }).default({ httpPort: 0 }),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
});
export type FactaConfig = z.infer<typeof FactaConfigSchema>;

/** Missing file gives the defaults. An invalid known key fails and names the key's path, never its value. */
export async function loadConfig(paths: FactaPaths): Promise<FactaConfig> {
  let text: string;
  try {
    text = await readFile(paths.config, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return FactaConfigSchema.parse({});
    throw error;
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("config.json is not valid JSON");
  }
  const parsed = FactaConfigSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const where = parsed.error.issues.map((issue) => (issue.path.length === 0 ? "(root)" : issue.path.join("."))).join(", ");
  throw new Error(`config.json is invalid at: ${where}`);
}
