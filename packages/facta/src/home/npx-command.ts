/*
 * The command that runs Facta from npm. `--ignore-scripts` is there because onnxruntime-node's
 * install script downloads GPU libraries that Facta never uses, and on Linux x64 a failed download
 * ends npx without a message (#118). It has to stand before the package name, or `facta` gets it.
 */

export const PACKAGE_NAME = "@qvan-studio/facta";

/** What the user types. `tag` is a version or dist-tag. */
export function npxCommand(args: string, tag?: string): string {
  const name = tag === undefined ? PACKAGE_NAME : `${PACKAGE_NAME}@${tag}`;
  return `npx --ignore-scripts ${name} ${args}`;
}
