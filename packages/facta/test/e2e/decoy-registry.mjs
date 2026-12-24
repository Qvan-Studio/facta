import { createServer } from "node:http";

/*
 * A made-up npm registry on loopback that offers a newer Facta whose tarball is not there: enough to
 * make the installed copy's `facta upgrade` run both `npm view` and `npx`.
 */

const NAME = "@qvan-studio/facta";
const VERSION = "999.0.0";

/** Resolves with `{ url, requests, close }`. */
export async function decoyRegistry() {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push(decodeURIComponent(request.url));
    const found = decodeURIComponent(request.url) === `/${NAME}`;
    response.writeHead(found ? 200 : 404, { "content-type": "application/json" });
    const dist = { tarball: `${url}/missing.tgz`, shasum: "0".repeat(40) };
    const versions = { [VERSION]: { name: NAME, version: VERSION, bin: { facta: "bin/facta.js" }, dist } };
    response.end(JSON.stringify(found ? { name: NAME, "dist-tags": { latest: VERSION }, versions } : { error: "Not found" }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((done) => server.close(done));
  return { url, requests, close };
}
