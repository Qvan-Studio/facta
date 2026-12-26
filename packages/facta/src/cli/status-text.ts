import { npxCommand } from "../home/npx-command.ts";
import { localTime } from "./printable.ts";
import type { StatusReport } from "./status-schema.ts";
import { syncRows, type TimeText } from "./status-sync-text.ts";

/* `facta status` for a person: one line per section, aligned, without colour. */

const LABEL_WIDTH = 13;

const row = (label: string, value: string): string => `${label.padEnd(LABEL_WIDTH)}${value}`;

function daemonText({ daemon }: StatusReport): string {
  const details = [
    daemon.pid === null ? "" : `pid ${daemon.pid}`,
    daemon.httpPort === null ? "" : `HTTP port ${daemon.httpPort}`,
    daemon.daemonVersion === null ? "" : `version ${daemon.daemonVersion}`,
    daemon.protocolVersion === null ? "" : `protocol ${daemon.protocolVersion}`,
    daemon.startedAt === null ? "" : `since ${daemon.startedAt}`,
  ].filter((detail) => detail !== "");
  const listed = details.length === 0 ? "" : `, ${details.join(", ")}`;
  if (daemon.state === "not_running") return `not running; log: ${daemon.log}`;
  if (daemon.state === "running") return `running${listed}`;
  if (daemon.state === "other_version") return `runs another version${listed}; log: ${daemon.log}`;
  return `not answering${listed}; ${daemon.problem ?? "unknown reason"}; log: ${daemon.log}`;
}

function installText({ install }: StatusReport): string {
  if (install.current === null) return "none";
  return `current ${install.current}; installed ${install.versions.join(", ")}`;
}

function nodeText({ install }: StatusReport): string {
  if (install.nodePath === null) return "n/a";
  if (install.nodePathExists === true) return install.nodePath;
  return `${install.nodePath} (node path missing: run ${npxCommand("init")} again)`;
}

function memoriesText({ memories }: StatusReport): string {
  if (memories === null) return "n/a (needs a running daemon)";
  const scopes = memories.byScope.map(({ scope, count }) => `${scope} ${count}`).join(", ");
  return scopes === "" ? String(memories.total) : `${memories.total} (${scopes})`;
}

function serviceText({ service }: StatusReport): string {
  if (service.kind === "none") return "none (this platform has no service manager)";
  const where = service.state === "not-installed" ? "" : `; ${service.definitionPath}`;
  return `${service.kind} ${service.state}${where}`;
}

function extractionText({ daemon, extraction }: StatusReport): string {
  if (extraction === undefined) return daemon.state === "running" ? "off" : "n/a (needs a running daemon)";
  const { provider, model, queued, running, failed, doneLast30Days, lastErrorCode } = extraction;
  const counts = `${queued} queued, ${running} running, ${failed} failed, ${doneLast30Days} done in 30 days`;
  const notes = [`on, ${provider} ${model}`, counts];
  if (provider === "openai-compatible" && !extraction.apiKeyPresent) {
    notes.push("API key missing: set the variable named by extraction.apiKeyEnv for the daemon");
  }
  if (lastErrorCode !== null) notes.push(`last error ${lastErrorCode}`);
  if (lastErrorCode === "unusable_answer") notes.push("the model's answer was not the expected JSON, or was cut off");
  if (lastErrorCode === "model_not_found" && provider === "ollama") notes.push(`run: ollama pull ${model}`);
  return notes.join("; ");
}

export function renderStatus(report: StatusReport, time: TimeText = localTime): string {
  const { agents, daemon } = report;
  const backlog = daemon.embedBacklog === null ? "n/a" : `${daemon.embedBacklog} to embed`;
  return [
    ...(report.setUp ? [] : [`not set up: run ${npxCommand("init")}`]),
    row("facta", report.cliVersion),
    row("home", report.home),
    row("daemon", daemonText(report)),
    row("backlog", backlog),
    row("install", installText(report)),
    row("node", nodeText(report)),
    row("memories", memoriesText(report)),
    row("claude code", `MCP ${agents.claudeCode.mcp}; hooks ${agents.claudeCode.hooks}`),
    row("codex", `MCP ${agents.codex.mcp}`),
    row("extraction", extractionText(report)),
    row("service", serviceText(report)),
    ...(report.sync === undefined ? [row("held ops", "n/a")] : []),
    ...syncRows(report, row, time),
  ].join("\n");
}
