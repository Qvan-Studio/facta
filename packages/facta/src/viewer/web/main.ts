import type { ScopesResponse } from "../api-types.js";
import { ApiError, createApi, currentSession, exchangeCode, type Api } from "./api.ts";
import { launchCode, parseRoute } from "./state.ts";
import { memoriesView } from "./views/memories.ts";
import { memoryView } from "./views/memory.ts";
import { scopeList } from "./views/scopes.ts";

/* Boot: trade the code in the fragment for a session, drop it from the address, then route. */

const EXPIRED_LINK = "This link has expired. Run facta viewer again.";
const ENDED = "Your viewer session has ended. Run facta viewer again.";

function byId(id: string): HTMLElement {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`the page has no #${id}`);
  return node;
}

function notice(text: string): void {
  byId("notice").textContent = text;
  byId("notice").hidden = false;
}

function close(text: string): void {
  byId("layout").hidden = true;
  byId("logout").hidden = true;
  notice(text);
}

const fail = (error: unknown): void => {
  if (error instanceof ApiError && error.status === 401) return; // `close` has already said it
  notice(error instanceof Error ? error.message : "Something went wrong");
};

let drawn = 0;

async function draw(api: Api): Promise<void> {
  const asked = ++drawn;
  const route = parseRoute(location.hash);
  byId("notice").hidden = true;
  const { scopes } = await api.get<ScopesResponse>("/viewer/api/scopes");
  if (asked !== drawn) return;
  byId("scopes").replaceChildren(scopeList(scopes, route.view === "memories" ? route.scope : undefined));
  const view =
    route.view === "memories"
      ? memoriesView(api, route.scope, fail)
      : await memoryView(api, route.id, { fail, refresh: () => void draw(api).catch(fail) });
  if (asked === drawn) byId("content").replaceChildren(view);
}

async function signIn(): Promise<string> {
  const code = launchCode(location.hash);
  if (code === null) return (await currentSession()).csrfToken;
  // Out of the address and the history before anything else can go wrong.
  history.replaceState(null, "", "/viewer");
  return (await exchangeCode(code)).csrfToken;
}

async function boot(): Promise<void> {
  // A new link pasted into this tab changes only the fragment: start over with it.
  window.addEventListener("hashchange", () => {
    if (launchCode(location.hash) !== null) location.reload();
  });
  let csrfToken: string;
  try {
    csrfToken = await signIn();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return close(EXPIRED_LINK);
    throw error;
  }
  const api = createApi(csrfToken, () => close(ENDED));
  const redraw = (): void => {
    if (launchCode(location.hash) === null) draw(api).catch(fail);
  };
  window.addEventListener("hashchange", redraw);
  byId("logout").hidden = false;
  byId("logout").addEventListener("click", () => {
    api.post("/viewer/api/logout").then(() => close("Logged out. Run facta viewer again."), fail);
  });
  redraw();
}

boot().catch(fail);
