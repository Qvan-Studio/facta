/*
 * Pure mapping from a git remote URL to a repository scope ("repo:<path>"). No I/O. Never log the
 * input: it can hold credentials.
 */

import { memoryScopeSchema } from "./op/schemas.ts";

const SEGMENT_PATTERN = /^[a-z0-9._-]{1,100}$/;
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\/(.*)$/i;
const SCP_PATTERN = /^(?:[^@/:\s]+@)?[^/:\s@]+:(.+)$/;
const MIN_SEGMENTS = 2;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

/** The path part of a remote, or null for a local remote and anything that is not a URL. */
function remotePath(url: string): string | null {
  const scheme = SCHEME_PATTERN.exec(url);
  if (scheme !== null) {
    if (scheme[1]?.toLowerCase() === "file") return null;
    const rest = scheme[2] ?? "";
    const slash = rest.indexOf("/");
    return slash === -1 ? null : rest.slice(slash + 1);
  }
  if (url.startsWith("/") || url.startsWith(".") || url.startsWith("\\")) return null;
  // Git reads a one-letter "host" as a Windows drive (`C:/repos/widgets.git`), so it is a local path.
  if (WINDOWS_DRIVE.test(url)) return null;
  const scp = SCP_PATTERN.exec(url);
  return scp === null ? null : (scp[1] ?? "");
}

function isSegment(segment: string): boolean {
  return segment !== "." && segment !== ".." && SEGMENT_PATTERN.test(segment);
}

/** `git@github.com:Acme/Widgets.git` becomes `repo:acme/widgets`; a local remote becomes null. */
export function normalizeRemoteUrl(url: string): string | null {
  const path = remotePath(url.trim());
  if (path === null) return null;
  const trimmed = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  const segments = trimmed
    .toLowerCase()
    .split("/")
    .filter((segment) => segment !== "_git");
  if (segments.length < MIN_SEGMENTS || !segments.every(isSegment)) return null;
  const scope = `repo:${segments.join("/")}`;
  // Only scopes a memory op accepts (segment count and length caps live in the op schema).
  return memoryScopeSchema.safeParse(scope).success ? scope : null;
}
