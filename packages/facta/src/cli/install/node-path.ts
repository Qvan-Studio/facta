/*
 * The Node path written into launchers and agent settings. `node` is deliberately not looked up on
 * PATH: a version manager such as fnm puts a per-shell temporary link there.
 */

/** `<prefix>/Cellar/<formula>/<version>/bin/node` */
const CELLAR_NODE = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/;

/**
 * `execPath`, except for Homebrew's versioned Cellar path, which `brew upgrade` removes: there the
 * `opt` link is used, when it leads to the same file.
 */
export async function stableNodePath(execPath: string, realpath: (path: string) => Promise<string>): Promise<string> {
  const match = CELLAR_NODE.exec(execPath);
  if (match === null) return execPath;
  const opt = `${match[1]}/opt/${match[2]}/bin/node`;
  try {
    return (await realpath(opt)) === (await realpath(execPath)) ? opt : execPath;
  } catch {
    return execPath;
  }
}
