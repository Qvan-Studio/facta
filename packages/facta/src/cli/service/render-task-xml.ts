import { createHash } from "node:crypto";
import { escapeXml, unescapeXml } from "./escape.ts";
import type { ServiceSpec } from "./types.ts";

/* The logon Scheduled Task, for one user and without administrator rights. */

const MARKER = /\[facta-home-sha256=([0-9a-f]{64})\]/;

/**
 * What says whose a registered task is. `schtasks` prints in the console's code page, so a path does
 * not survive the trip, but this is ASCII. Windows paths ignore case, so the hash does too.
 */
export const homeHash = (home: string): string => createHash("sha256").update(home.toLowerCase()).digest("hex");

export function renderTaskXml({ program, args, env }: ServiceSpec, userId: string): string {
  const user = `<UserId>${escapeXml(userId)}</UserId>`;
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>Facta memory daemon [facta-home-sha256=${homeHash(env.FACTA_HOME ?? "")}]</Description>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    `      ${user}`,
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      ${user}`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    // The default would stop the daemon after 72 hours.
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Hidden>true</Hidden>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(program)}</Command>`,
    `      <Arguments>${escapeXml(args.join(" "))}</Arguments>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

/** The command a task definition runs, or null. */
export function commandInTask(xml: string): string | null {
  const found = /<Command>([^<]*)<\/Command>/.exec(xml);
  return found === null ? null : unescapeXml(found[1] as string);
}

/** The `homeHash` in a task definition, or null. */
export const homeHashInTask = (xml: string): string | null => MARKER.exec(xml)?.[1] ?? null;
