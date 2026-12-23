/* Semantic version order (semver.org, rule 11), so no dependency is needed for one comparison. */

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;
const NUMERIC = /^\d+$/;

/** True for a version that is also safe to use as a directory name. */
export function isVersion(text: string): boolean {
  return VERSION.test(text);
}

function parse(version: string): { core: number[]; pre: string[] } {
  const match = VERSION.exec(version);
  if (match === null) throw new Error(`"${version}" is not a version`);
  return { core: [match[1], match[2], match[3]].map(Number), pre: match[4]?.split(".") ?? [] };
}

const order = <T extends number | string>(a: T, b: T): -1 | 0 | 1 => (a < b ? -1 : a > b ? 1 : 0);

/** Numbers sort before words; two numbers compare as numbers. */
function compareIdentifiers(a: string, b: string): -1 | 0 | 1 {
  const numeric = NUMERIC.test(a);
  if (numeric !== NUMERIC.test(b)) return numeric ? -1 : 1;
  return numeric ? order(Number(a), Number(b)) : order(a, b);
}

/** A release is newer than its prereleases; a longer prerelease is newer than its prefix. */
function comparePrerelease(a: readonly string[], b: readonly string[]): -1 | 0 | 1 {
  if (a.length === 0 || b.length === 0) return order(b.length, a.length);
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const result = compareIdentifiers(a[i] as string, b[i] as string);
    if (result !== 0) return result;
  }
  return order(a.length, b.length);
}

export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const left = parse(a);
  const right = parse(b);
  for (const [i, value] of left.core.entries()) {
    const result = order(value, right.core[i] as number);
    if (result !== 0) return result;
  }
  return comparePrerelease(left.pre, right.pre);
}
