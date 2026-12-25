/* What two replicas hash to compare their live heads. The caller does the hashing. */

export function headsDigestInput(heads: readonly { readonly versionId: string; readonly pinned: boolean }[]): string {
  return [...heads]
    .sort((a, b) => (a.versionId < b.versionId ? -1 : a.versionId > b.versionId ? 1 : 0))
    .map(({ versionId, pinned }) => `${versionId}:${pinned ? "p" : "u"}`)
    .join("\n");
}
