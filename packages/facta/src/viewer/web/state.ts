/* Pure view state: what the address says, and where paging is. No DOM, so it is tested in Node. */

export type Route =
  | { readonly view: "memories"; readonly scope: string | null }
  | { readonly view: "memory"; readonly id: string };

const EVERYTHING: Route = { view: "memories", scope: null };

/** The launch code in `#code=…`, or null. */
export function launchCode(hash: string): string | null {
  return /^#code=([A-Za-z0-9_-]+)$/.exec(hash)?.[1] ?? null;
}

export function routeHash(route: Route): string {
  if (route.view === "memory") return `#/memory/${encodeURIComponent(route.id)}`;
  return route.scope === null ? "#/" : `#/scope/${encodeURIComponent(route.scope)}`;
}

export function parseRoute(hash: string): Route {
  const [, kind, value] = /^#\/(scope|memory)\/([^/]+)$/.exec(hash) ?? [];
  if (value === undefined) return EVERYTHING;
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return EVERYTHING;
  }
  return kind === "memory" ? { view: "memory", id: decoded } : { view: "memories", scope: decoded };
}

export interface Pages {
  /** The cursor of the page on screen; null for the first. */
  readonly cursor: string | null;
  /** The cursors of the pages before it, oldest first. */
  readonly previous: readonly (string | null)[];
}

export const firstPage = (): Pages => ({ cursor: null, previous: [] });

export const forwardPage = (pages: Pages, next: string): Pages => ({
  cursor: next,
  previous: [...pages.previous, pages.cursor],
});

export function backPage(pages: Pages): Pages {
  if (pages.previous.length === 0) return pages;
  return { cursor: pages.previous.at(-1) ?? null, previous: pages.previous.slice(0, -1) };
}
