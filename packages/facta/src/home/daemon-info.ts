import { readFile, rm } from "node:fs/promises";
import { z } from "zod";
import type { FactaPaths } from "./paths.ts";
import { writeFileAtomic } from "./secure-fs.ts";

/** `daemon.json`: a hint for clients (pid, port). Clients still verify by connecting. */
export const DaemonInfoSchema = z.looseObject({
  pid: z.number().int().positive(),
  httpPort: z.number().int().min(0).max(65535).nullable(),
  protocolVersion: z.string(),
  daemonVersion: z.string(),
  socketPath: z.string(),
  startedAt: z.iso.datetime(),
});
export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;

export async function writeDaemonInfo(paths: FactaPaths, info: DaemonInfo): Promise<void> {
  await writeFileAtomic(paths.daemonInfo, `${JSON.stringify(info, null, 2)}\n`);
}

/** The parsed file, or null when it is missing or unusable (it is only a hint). */
export async function readDaemonInfo(paths: FactaPaths): Promise<DaemonInfo | null> {
  try {
    const parsed = DaemonInfoSchema.safeParse(JSON.parse(await readFile(paths.daemonInfo, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function removeDaemonInfo(paths: FactaPaths): Promise<void> {
  await rm(paths.daemonInfo, { force: true });
}
