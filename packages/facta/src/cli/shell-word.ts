/** `word` as it can be pasted into a shell: quoted only when it has to be. */
export function shellWord(word: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return /^[\w.:\\/@+=,-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w.:/@+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}
