import { systemdQuote, systemdUnquote } from "./escape.ts";
import type { ServiceSpec } from "./types.ts";

/* The `systemd --user` unit. */

export function renderSystemd({ program, args, env }: ServiceSpec): string {
  // `:` turns variable substitution off, which would otherwise read a `$` in the path.
  const literal = program.includes("$") ? ":" : "";
  return [
    "[Unit]",
    "Description=Facta memory daemon",
    "",
    "[Service]",
    `ExecStart=${[`${literal}${systemdQuote(program)}`, ...args].join(" ")}`,
    ...Object.entries(env).map(([name, value]) => `Environment=${systemdQuote(`${name}=${value}`)}`),
    "Restart=on-failure",
    "RestartSec=2",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** The `FACTA_HOME` a unit sets, or null. */
export function homeInUnit(unit: string): string | null {
  const found = /^Environment="FACTA_HOME=(.*)"$/m.exec(unit);
  return found === null ? null : systemdUnquote(found[1] as string);
}
