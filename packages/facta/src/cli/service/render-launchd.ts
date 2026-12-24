import { posix } from "node:path";
import { escapeXml, unescapeXml } from "./escape.ts";
import type { ServiceSpec } from "./types.ts";

/* The LaunchAgent's property list (launchd.plist(5)). */

const string = (text: string): string => `<string>${escapeXml(text)}</string>`;

export function renderLaunchd({ label, program, args, env, logDir }: ServiceSpec): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  ${string(label)}`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    ...[program, ...args].map((word) => `    ${string(word)}`),
    "  </array>",
    "  <key>EnvironmentVariables</key>",
    "  <dict>",
    ...Object.entries(env).flatMap(([name, value]) => [`    <key>${escapeXml(name)}</key>`, `    ${string(value)}`]),
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>StandardOutPath</key>",
    `  ${string(posix.join(logDir, "daemon.out.log"))}`,
    "  <key>StandardErrorPath</key>",
    `  ${string(posix.join(logDir, "daemon.err.log"))}`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

/** The `FACTA_HOME` a property list sets, or null. */
export function homeInPlist(plist: string): string | null {
  const found = /<key>FACTA_HOME<\/key>\s*<string>([^<]*)<\/string>/.exec(plist);
  return found === null ? null : unescapeXml(found[1] as string);
}
