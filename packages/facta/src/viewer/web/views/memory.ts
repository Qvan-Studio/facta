import type { BlameEntry, BlameResponse, HistoryResponse, MemoryDetail, VersionEntry } from "../../api-types.js";
import type { Api } from "../api.ts";
import { button, el } from "../dom.ts";
import { routeHash } from "../state.ts";

/* One memory: its text, pin and forget, and the History and Blame tabs. */

export interface MemoryActions {
  readonly fail: (error: unknown) => void;
  /** Draws the page again after a change. */
  readonly refresh: () => void;
}

const who = (entry: { agent: string | null; sessionId: string | null }): string =>
  `${entry.agent ?? "not recorded"} / ${entry.sessionId ?? "not recorded"}`;

function versionRow(version: VersionEntry): HTMLElement {
  const facts = [version.state, version.at, version.opType, who(version), `device ${version.deviceId.slice(0, 8)}`];
  return el("div", { class: "entry" }, [
    el("p", { class: "text", text: version.text ?? "content removed" }),
    el("div", { class: "meta", text: facts.join(" · ") }),
  ]);
}

function blameRow(op: BlameEntry): HTMLElement {
  const device = `${op.deviceId.slice(0, 8)}${op.isThisDevice ? " (this device)" : ""}`;
  const cells = [op.at, `${op.opType}${op.contentRemoved ? " (content removed)" : ""}`, device, who(op)];
  return el("tr", {}, cells.map((text) => el("td", { text })));
}

function blameTable(ops: readonly BlameEntry[]): HTMLElement {
  const headings = ["Time", "Operation", "Device", "Agent / session"].map((text) => el("th", { text }));
  return el("table", {}, [el("thead", {}, [el("tr", {}, headings)]), el("tbody", {}, ops.map(blameRow))]);
}

function tabs(api: Api, base: string, fail: (error: unknown) => void): HTMLElement[] {
  const panel = el("div");
  let latest = 0;
  const loaders = {
    History: async () => (await api.get<HistoryResponse>(`${base}/history`)).versions.map(versionRow),
    Blame: async () => [blameTable((await api.get<BlameResponse>(`${base}/blame`)).ops)],
  };
  const buttons = Object.entries(loaders).map(([name, load]) => {
    const tab = button(name, () => {
      const asked = ++latest;
      buttons.forEach((other) => other.setAttribute("aria-selected", String(other === tab)));
      load().then((nodes) => {
        if (asked === latest) panel.replaceChildren(...nodes);
      }, fail);
    }, { role: "tab" });
    return tab;
  });
  buttons[0]?.click();
  return [el("div", { class: "bar", attrs: { role: "tablist" } }, buttons), panel];
}

function actions(api: Api, base: string, memory: MemoryDetail, { fail, refresh }: MemoryActions): HTMLElement {
  const pin = button(memory.pinned ? "Unpin" : "Pin", () => {
    api.post(`${base}/pin`, { pinned: !memory.pinned }).then(refresh, fail);
  });
  const forget = button("Forget", () => {
    if (!window.confirm("Forget this memory? Its text is removed and cannot be restored.")) return;
    api.post(`${base}/forget`).then(() => {
      location.hash = routeHash({ view: "memories", scope: memory.scope });
    }, fail);
  });
  forget.className = "danger";
  return el("div", { class: "bar" }, [pin, forget]);
}

export async function memoryView(api: Api, id: string, on: MemoryActions): Promise<HTMLElement> {
  const base = `/viewer/api/memories/${encodeURIComponent(id)}`;
  const memory = await api.get<MemoryDetail>(base);
  const facts = [
    memory.scope,
    memory.kind,
    memory.source,
    `created ${memory.createdAt}`,
    `${memory.versionCount} version(s)`,
    ...(memory.tags.length === 0 ? [] : [`tags: ${memory.tags.join(", ")}`]),
    ...(memory.pinned ? ["pinned"] : []),
  ];
  return el("section", {}, [
    el("h2", {}, [el("a", { text: memory.scope, attrs: { href: routeHash({ view: "memories", scope: memory.scope }) } })]),
    el("div", { class: "entry" }, [
      el("p", { class: "text", text: memory.text }),
      el("div", { class: "meta", text: facts.join(" · ") }),
    ]),
    actions(api, base, memory, on),
    ...tabs(api, base, on.fail),
  ]);
}
