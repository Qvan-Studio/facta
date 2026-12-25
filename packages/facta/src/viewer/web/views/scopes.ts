import type { ScopeEntry } from "../../api-types.js";
import { el } from "../dom.ts";
import { routeHash } from "../state.ts";

/** The scope list, with "All memories" first. `current` is null for that entry. */
export function scopeList(scopes: readonly ScopeEntry[], current: string | null | undefined): HTMLElement {
  const link = (scope: string | null, label: string): HTMLElement =>
    el("li", {}, [
      el("a", {
        text: label,
        attrs: { href: routeHash({ view: "memories", scope }), ...(scope === current ? { "aria-current": "page" } : {}) },
      }),
    ]);
  const total = scopes.reduce((sum, entry) => sum + entry.count, 0);
  return el("ul", {}, [
    link(null, `All memories (${total})`),
    ...scopes.map((entry) => link(entry.scope, `${entry.scope} (${entry.count})`)),
  ]);
}
