import { readFile } from "node:fs/promises";
import { join } from "node:path";

/*
 * The page's files, read once at daemon start and served by exact name from memory: request
 * input is never joined to a path. The list is explicit because the build output directory
 * also holds this module and the rest of the server code.
 */

export const VIEWER_ASSET_FILES = [
  "index.html",
  "app.css",
  "main.js",
  "api.js",
  "dom.js",
  "state.js",
  "views/scopes.js",
  "views/memories.js",
  "views/memory.js",
] as const;

export interface ViewerAsset {
  readonly body: Buffer;
  readonly type: string;
}

export type ViewerAssets = ReadonlyMap<string, ViewerAsset>;

const TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
};

/** The names the page needs that `assets` lacks. */
export const missingViewerAssets = (assets: ViewerAssets): string[] => VIEWER_ASSET_FILES.filter((name) => !assets.has(name));

/** The files of `dir` that exist. A source checkout that was never built has none. */
export async function loadViewerAssets(dir: string): Promise<ViewerAssets> {
  const loaded = await Promise.all(
    VIEWER_ASSET_FILES.map(async (name) => {
      try {
        const body = await readFile(join(dir, name));
        return [name, { body, type: TYPES[name.slice(name.lastIndexOf(".") + 1)] ?? "" }] as const;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    }),
  );
  return new Map(loaded.filter((entry) => entry !== null));
}
