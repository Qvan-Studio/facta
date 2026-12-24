import assert from "node:assert/strict";
import { run } from "./run.mjs";

/* Running the command `init` ends with, as a user who pastes it would: from its output, in a shell. */

export function printedCommand(stdout) {
  const found = /^To check on it: (.+?)\r?$/m.exec(stdout);
  assert.ok(found, "init printed no command");
  return found[1];
}

/** `/bin/sh`; on Windows both cmd.exe and PowerShell, which read a command line differently. */
export function shellsFor(command, platform = process.platform) {
  if (platform !== "win32") return [{ program: "/bin/sh", args: ["-c", command], verbatim: false }];
  // `/s` takes off the outer quotes and leaves the command as typed; Base64 does the same for PowerShell.
  const encoded = Buffer.from(command, "utf16le").toString("base64");
  return [
    { program: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true },
    { program: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], verbatim: false },
  ];
}

/** The result of the command in each shell of this platform. */
export async function runPrinted(command, options) {
  const results = [];
  for (const { program, args, verbatim } of shellsFor(command)) results.push(await run(program, args, { ...options, verbatim }));
  return results;
}
