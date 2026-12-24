import assert from "node:assert/strict";
import { run } from "./run.mjs";

/* Running the command `init` ends with, as a user who pastes it would: from its output, in a shell. */

/**
 * The lines init printed, each with the shell it names: one for any shell (`shell` null), or on
 * Windows one for PowerShell and one for cmd.exe.
 */
export function printedCommands(stdout) {
  const any = /^To check on it: (.+?)\r?$/m.exec(stdout);
  if (any) return [{ shell: null, command: any[1] }];
  const powershell = /^To check on it, in PowerShell: (.+?)\r?$/m.exec(stdout);
  assert.ok(powershell, "init printed no command");
  const cmd = /^ *in cmd\.exe: (.+?)\r?$/m.exec(stdout);
  assert.ok(cmd, "init printed no line for cmd.exe");
  return [
    { shell: "PowerShell", command: powershell[1] },
    { shell: "cmd.exe", command: cmd[1] },
  ];
}

const cmdShell = (command) =>
  // `/s` takes off the outer quotes and leaves the command as typed.
  ({ program: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true });

const powerShell = (command) => {
  // Base64 reaches PowerShell as typed.
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  return { program: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], verbatim: false };
};

/** `/bin/sh`; on Windows the shell the line is for, or both when it is for any. */
export function shellsFor({ shell, command }, platform = process.platform) {
  if (platform !== "win32") return [{ program: "/bin/sh", args: ["-c", command], verbatim: false }];
  if (shell === "PowerShell") return [powerShell(command)];
  if (shell === "cmd.exe") return [cmdShell(command)];
  return [cmdShell(command), powerShell(command)];
}

/** The result of every line in its shell. */
export async function runPrinted(lines, options) {
  const results = [];
  for (const { program, args, verbatim } of lines.flatMap((line) => shellsFor(line))) {
    results.push(await run(program, args, { ...options, verbatim }));
  }
  return results;
}
