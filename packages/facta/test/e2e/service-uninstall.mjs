import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { installedPackage, shutdownDaemon } from "./daemon-control.mjs";
import { assertServiceAllowed } from "./preflight.mjs";

/*
 * Removes the service the E2E installed for `--home`, through the installed package's
 * ServiceManager.uninstall(), which leaves a service of another home alone. There is no CLI command
 * for this yet. Only e2e.yml runs it.
 */

const { values } = parseArgs({ options: { home: { type: "string" } } });
if (!values.home) throw new Error("Usage: service-uninstall.mjs --home <home>");
assertServiceAllowed();
const home = resolve(values.home);
// The manager finds its files through the user's home, as the installed CLI did.
Object.assign(process.env, { HOME: home, USERPROFILE: home });
delete process.env.XDG_CONFIG_HOME;
delete process.env.FACTA_HOME;

const load = (file) => import(pathToFileURL(join(installedPackage(home), "dist", file)).href);
let modules;
try {
  modules = await Promise.all(["cli/service-access.js", "home/paths.js"].map(load));
} catch (error) {
  if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
}
if (modules !== undefined) {
  const [{ createServiceFor }, { factaPaths }] = modules;
  await createServiceFor(factaPaths())?.uninstall();
  await shutdownDaemon(home);
}
process.stdout.write(modules === undefined ? "Nothing installed; no service to remove.\n" : "Removed the service.\n");
