// The viewer's HTML and CSS, which tsc does not copy, into the build output beside its modules.
import { copyFile, mkdir } from "node:fs/promises";

const from = new URL("../src/viewer/web/", import.meta.url);
const to = new URL("../dist/viewer/", import.meta.url);

await mkdir(to, { recursive: true });
for (const name of ["index.html", "app.css"]) await copyFile(new URL(name, from), new URL(name, to));
