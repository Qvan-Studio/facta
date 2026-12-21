/** "major.minor": a minor bump adds methods, a major bump breaks the protocol. */
export const IPC_PROTOCOL_VERSION = "1.0";

/** The Facta release this build belongs to; the daemon reports it in `hello` and `daemon.status`. */
export const FACTA_VERSION = "0.1.0";

const VERSION_PATTERN = /^(\d+)\.\d+$/;

/** True when both versions are well formed and their majors are equal. */
export function isCompatible(a: string, b: string): boolean {
  const left = VERSION_PATTERN.exec(a);
  const right = VERSION_PATTERN.exec(b);
  return left !== null && right !== null && left[1] === right[1];
}
