import type { MemoryListItem, MemoryListResponse, SearchResponse } from "../../api-types.js";
import type { Api } from "../api.ts";
import { button, el } from "../dom.ts";
import { backPage, firstPage, forwardPage, routeHash, type Pages } from "../state.ts";

/* One scope's memories (or all of them), newest first, 50 to a page, and the search box. */

function itemRow(item: MemoryListItem): HTMLElement {
  const facts = [item.scope, item.kind, item.source, item.updatedAt, ...(item.pinned ? ["pinned"] : [])];
  return el("li", {}, [
    el("p", { class: "text", text: item.preview }),
    el("div", { class: "meta" }, [
      el("a", { text: "Details", attrs: { href: routeHash({ view: "memory", id: item.id }) } }),
      ` ${facts.join(" · ")}`,
    ]),
  ]);
}

function itemList(items: readonly MemoryListItem[], empty: string): HTMLElement {
  return items.length === 0 ? el("p", { class: "meta", text: empty }) : el("ul", { class: "items" }, items.map(itemRow));
}

function searchForm(onSearch: (query: string) => void): HTMLElement {
  const input = el("input", { attrs: { type: "search", name: "query", maxlength: "2000", "aria-label": "Search", placeholder: "Search" } });
  const form = el("form", { class: "bar" }, [input, el("button", { text: "Search", attrs: { type: "submit" } })]);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    onSearch(input.value.trim());
  });
  return form;
}

export function memoriesView(api: Api, scope: string | null, fail: (error: unknown) => void): HTMLElement {
  const results = el("div");
  let latest = 0;

  /** Only the answer to the last thing asked for is shown. */
  function show(load: () => Promise<Node[]>): void {
    const asked = ++latest;
    load().then((nodes) => {
      if (asked === latest) results.replaceChildren(...nodes);
    }, fail);
  }

  function showPage(pages: Pages): void {
    const query = new URLSearchParams({
      ...(scope === null ? {} : { scope }),
      ...(pages.cursor === null ? {} : { cursor: pages.cursor }),
    });
    show(async () => {
      const page = await api.get<MemoryListResponse>(`/viewer/api/memories?${query}`);
      const newer = button("Newer", () => showPage(backPage(pages)));
      const older = button("Older", () => showPage(forwardPage(pages, page.nextCursor ?? "")));
      newer.disabled = pages.previous.length === 0;
      older.disabled = page.nextCursor === null;
      return [itemList(page.items, "No memories here."), el("div", { class: "bar" }, [newer, older])];
    });
  }

  function search(query: string): void {
    if (query === "") return showPage(firstPage());
    show(async () => {
      const found = await api.post<SearchResponse>("/viewer/api/search", { query, ...(scope === null ? {} : { scope }) });
      return [itemList(found.items, "Nothing matches.")];
    });
  }

  showPage(firstPage());
  return el("section", {}, [el("h2", { text: scope ?? "All memories" }), searchForm(search), results]);
}
