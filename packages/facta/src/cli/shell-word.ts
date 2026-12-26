/**
 * `word` as an argument pasted into a shell: quoted only when it has to be. Not for the word that
 * names the program: PowerShell reads a quoted first word as a string, not as something to run.
 */
export function shellWord(word: string, platform: NodeJS.Platform): string {
  if (platform === "win32") return /^[\w.:\\/@+=,-]+$/.test(word) ? word : `"${word}"`;
  return /^[\w.:/@+=,-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/** A value to set, or null to unset. */
export type Variables = Readonly<Record<string, string | null>>;

/**
 * `command` with variables of its environment set or unset, as a line to paste: for sh, or for
 * PowerShell on Windows, where they then stay for that window.
 */
export function withVariables(variables: Variables, command: string, platform: NodeJS.Platform): string {
  const entries = Object.entries(variables);
  if (platform === "win32") {
    const quoted = (value: string | null): string =>
      value === null ? "$null" : `'${value.replaceAll(POWERSHELL_QUOTE, "$&$&")}'`;
    return [...entries.map(([name, value]) => `$env:${name}=${quoted(value)}`), command].join("; ");
  }
  const unset = entries.flatMap(([name, value]) => (value === null ? ["-u", name] : []));
  const set = entries.flatMap(([name, value]) => (value === null ? [] : [`${name}=${shellWord(value, platform)}`]));
  return [...(unset.length === 0 ? [] : ["env", ...unset]), ...set, command].join(" ");
}

/**
 * cmd.exe and PowerShell run these unquoted: letters and digits of any script, and no character that
 * splits or starts something in either. `~` is in Windows' short names.
 */
const WINDOWS_BARE_PATH = /^[\p{L}\p{M}\p{N}_.:\\/@+~-]+$/u;

/** PowerShell ends a single-quoted string at any of these, and reads it doubled as itself. */
const POWERSHELL_QUOTE = /['\u2018\u2019\u201a\u201b]/g;

/** The start of a command line that runs a program: one for any shell, or one for each on Windows. */
export type ShellCommand = string | { readonly powershell: string; readonly cmd: string };

/**
 * How to run `path`. No quoted form means the same in cmd.exe and PowerShell for every path, so a
 * Windows path that needs quotes gets one of each. Not tried on Windows: with no space in such a
 * path, PowerShell's may still fail, as Windows runs a batch file through `cmd /c`, which can drop
 * the quotes. cmd.exe also expands `%NAME%` inside quotes.
 */
export function shellCommand(path: string, platform: NodeJS.Platform): ShellCommand {
  if (platform !== "win32") return shellWord(path, platform);
  if (WINDOWS_BARE_PATH.test(path)) return path;
  return { powershell: `& '${path.replaceAll(POWERSHELL_QUOTE, "$&$&")}'`, cmd: `"${path}"` };
}
