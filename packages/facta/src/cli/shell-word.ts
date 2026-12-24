/**
 * `word` as an argument pasted into a shell: quoted only when it has to be. Not for the word that
 * names the program: PowerShell reads a quoted first word as a string, not as something to run.
 */
export function shellWord(word: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return /^[\w.:\\/@+=,-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w.:/@+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * cmd.exe and PowerShell run these unquoted: letters and digits of any script, and no character that
 * splits or starts something in either. `~` is in Windows' short names.
 */
const WINDOWS_BARE_PATH = /^[\p{L}\p{M}\p{N}_.:\\/@+~-]+$/u;

/**
 * The start of a command line that runs `path`. Windows: a path that needs quotes goes through
 * `cmd /c`, which both shells run. A path with a character cmd.exe reads (`&()^`) still breaks there.
 */
export function shellCommand(path: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return shellWord(path, platform);
  return WINDOWS_BARE_PATH.test(path) ? path : `cmd /c "${path}"`;
}
