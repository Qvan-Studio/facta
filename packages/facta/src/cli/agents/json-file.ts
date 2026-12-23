import { chmod, lstat, mkdir, readFile, readlink, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "../../home/secure-fs.ts";

/*
 * Editing a file that belongs to the user. A symlink (dotfile managers) stays a symlink and its
 * target is written; the mode is kept; the first rewrite leaves a backup that is never replaced.
 */

export type Eol = "\n" | "\r\n";

export interface UserFile {
  readonly path: string; // as the agent names it
  readonly target: string; // what `path` resolves to, and what gets written
  readonly text: string | null; // without the byte order mark; null when there is no file
  readonly mode: number;
  readonly eol: Eol;
  readonly bom: boolean;
}

/** The file cannot be edited safely. The message names it and never quotes its content. */
export class AgentFileError extends Error {
  constructor(path: string, problem: string) {
    super(`${path}: ${problem}. Facta did not change it.`);
    this.name = "AgentFileError";
  }
}

const NEW_FILE_MODE = 0o600;
const MAX_LINKS = 40;
const BOM = "\uFEFF";

const isMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

/** Follows links by hand: `realpath` fails on a link whose target does not exist yet. */
async function resolveLinks(path: string): Promise<string> {
  let current = path;
  for (let hops = 0; hops < MAX_LINKS; hops += 1) {
    try {
      if (!(await lstat(current)).isSymbolicLink()) return current;
    } catch (error) {
      if (isMissing(error)) return current;
      throw error;
    }
    current = resolve(dirname(current), await readlink(current));
  }
  throw new AgentFileError(path, "too many symbolic links");
}

export async function readUserFile(path: string): Promise<UserFile> {
  const target = await resolveLinks(path);
  let bytes: Buffer;
  let mode: number;
  try {
    bytes = await readFile(target);
    mode = (await stat(target)).mode & 0o777;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return { path, target, text: null, mode: NEW_FILE_MODE, eol: "\n", bom: false };
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new AgentFileError(path, "not valid UTF-8");
  }
  const bom = decoded.startsWith(BOM);
  const text = bom ? decoded.slice(1) : decoded;
  return { path, target, text, mode, eol: text.includes("\r\n") ? "\r\n" : "\n", bom };
}

/** `open` applies the umask to a new file's mode, so it is set again afterwards. */
async function setMode(path: string, mode: number): Promise<void> {
  if (process.platform !== "win32") await chmod(path, mode);
}

/** Written atomically: a backup cut short by a full disk would be kept for good. */
async function backUp(file: UserFile): Promise<void> {
  const backup = `${file.path}.facta-backup`;
  const exists = await lstat(backup).then(
    () => true,
    (error: unknown) => {
      if (isMissing(error)) return false;
      throw error;
    },
  );
  if (exists) return;
  await writeFileAtomic(backup, await readFile(file.target), file.mode);
  await setMode(backup, file.mode);
}

export async function writeUserFile(file: UserFile, text: string): Promise<void> {
  if (text === file.text) return;
  if (file.text === null) await mkdir(dirname(file.target), { recursive: true, mode: 0o700 });
  else await backUp(file);
  await writeFileAtomic(file.target, file.bom ? `${BOM}${text}` : text, file.mode);
  await setMode(file.target, file.mode);
}

const JsonObject = z.record(z.string(), z.unknown());

export function readJsonObject(file: UserFile): Record<string, unknown> {
  if (file.text === null || file.text.trim() === "") return {};
  let value: unknown;
  try {
    value = JSON.parse(file.text);
  } catch {
    throw new AgentFileError(file.path, "not valid JSON");
  }
  // The parsed value, not zod's copy of it: a copy drops a `__proto__` key.
  if (!JsonObject.safeParse(value).success) throw new AgentFileError(file.path, "not a JSON object");
  return value as Record<string, unknown>;
}

export function renderJson(value: unknown, eol: Eol): string {
  return `${JSON.stringify(value, null, 2)}\n`.replaceAll("\n", eol);
}
