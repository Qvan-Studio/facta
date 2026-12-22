import { open, readFile } from "node:fs/promises";
import type { FactaPaths } from "./paths.ts";
import { assertPrivateFile } from "./secure-fs.ts";

/* The IPC token: 32 random bytes, base64url without padding (43 chars), file mode 0600. Never
 * printed, never logged. */

const TOKEN_BYTES = 32;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const READ_RETRIES = 20;
const READ_RETRY_MS = 10;

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** The token, or null when none exists yet. Throws when the file is corrupt or too permissive. */
export async function readToken(paths: FactaPaths): Promise<string | null> {
  let text: string;
  try {
    await assertPrivateFile(paths.token);
    text = (await readFile(paths.token, "utf8")).trim();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  if (!TOKEN_PATTERN.test(text)) throw new Error("The Facta token file is corrupt; delete it and run `facta init`");
  return text;
}

/** Reads the token a concurrent creator is still writing: its file exists but may be empty. */
async function readCreated(paths: FactaPaths): Promise<string> {
  for (let attempt = 0; attempt < READ_RETRIES; attempt++) {
    try {
      const token = await readToken(paths);
      if (token !== null) return token;
    } catch (error) {
      if (attempt === READ_RETRIES - 1) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, READ_RETRY_MS));
  }
  throw new Error("The Facta token file could not be read");
}

/** Creates the token with `open(path, 'wx', 0o600)` when missing; otherwise returns the existing one. */
export async function ensureToken(paths: FactaPaths): Promise<string> {
  const existing = await readToken(paths);
  if (existing !== null) return existing;
  const token = Buffer.from(crypto.getRandomValues(new Uint8Array(TOKEN_BYTES))).toString("base64url");
  try {
    const handle = await open(paths.token, "wx", 0o600);
    try {
      await handle.writeFile(token);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return token;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readCreated(paths);
  }
}
