import { resolveInstalledHome } from "../home/installed-home.ts";

/** When FACTA_HOME is not set, an installed copy uses the home it was installed into, and so do its child processes. */
export async function adoptInstalledHome(): Promise<void> {
  if (process.env.FACTA_HOME !== undefined && process.env.FACTA_HOME !== "") return;
  const home = await resolveInstalledHome(process.argv[1]);
  if (home !== null) process.env.FACTA_HOME = home;
}
