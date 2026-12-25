import { registerHooks } from "node:module";

/*
 * Preloaded with `--import` into a child process that stands in for a Node from before
 * `node:sqlite`: the module does not resolve, the version reads old, and stdin passes for a
 * terminal, so `facta init` gets as far as it would for a person without `--yes`.
 */

const version = Object.getOwnPropertyDescriptor(process.versions, "node");
Object.defineProperty(process.versions, "node", { ...version, value: "20.19.2" });
process.stdin.isTTY = true;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "node:sqlite") return nextResolve(specifier, context);
    throw Object.assign(new Error("No such built-in module: node:sqlite"), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
  },
});
