import { statSync } from "node:fs";
import { delimiter, join } from "node:path";

/* The environment of the processes the install E2E starts. */

/** Anything here could point a child at the developer's own setup. */
const REMOVED = /^(HOME|USERPROFILE|XDG_CONFIG_HOME|CLAUDE_CONFIG_DIR|CODEX_HOME|FACTA_.*|FAKE_CLAUDE_LOG|NETGUARD_LOG|NODE_OPTIONS|PATH)$/i;
/** npm settings inherited from a `bun run` or `npm` parent, except where to download from. */
const NPM_SETTING = /^npm_(?!config_registry$)/i;

/** `--require` for NODE_OPTIONS. Quoted, because of spaces; forward slashes, because a backslash there escapes. */
export function nodeOptionsRequire(file) {
  if (file.includes('"')) throw new Error(`Cannot put a path containing a quote into NODE_OPTIONS: ${file}`);
  return `--require "${file.replaceAll("\\", "/")}"`;
}

/** Windows names PATH in any case. */
const pathOf = (env) => env[Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH"] ?? "";

/**
 * This process's environment moved into `home`: HOME and USERPROFILE are it, CLAUDE_CONFIG_DIR,
 * CODEX_HOME and FACTA_HOME are unset, and `pathDirs` come first on PATH.
 */
export function childEnv(home, pathDirs, base = process.env) {
  const kept = Object.entries(base).filter(([key]) => !REMOVED.test(key) && !NPM_SETTING.test(key));
  return {
    ...Object.fromEntries(kept),
    HOME: home,
    USERPROFILE: home,
    PATH: [...pathDirs, pathOf(base)].join(delimiter),
    FAKE_CLAUDE_LOG: join(home, "fake-claude.log"),
    npm_config_cache: join(home, "npm-cache"),
    npm_config_update_notifier: "false",
  };
}

const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/** The full path of `name` on the PATH of `env`, or null. On Windows only the kinds cmd.exe runs. */
export function findOnPath(name, env, windows = process.platform === "win32") {
  const names = windows ? [".exe", ".cmd", ".bat"].map((extension) => `${name}${extension}`) : [name];
  for (const dir of pathOf(env).split(delimiter)) {
    const found = dir === "" ? undefined : names.map((file) => join(dir.replaceAll('"', ""), file)).find(isFile);
    if (found !== undefined) return found;
  }
  return null;
}
