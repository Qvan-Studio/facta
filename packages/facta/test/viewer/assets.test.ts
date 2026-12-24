import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeEmbedder } from "../../src/adapters/embedder-fake/fake-embedder.ts";
import { createMemoryStore } from "../../src/adapters/memory/index.ts";
import type { Logger, LogFields } from "../../src/daemon/log.ts";
import { wireDaemon } from "../../src/daemon/wire.ts";
import { FactaConfigSchema } from "../../src/home/config.ts";
import { factaPaths } from "../../src/home/paths.ts";
import { loadViewerAssets, VIEWER_ASSET_FILES } from "../../src/viewer/assets.ts";

/* Reading the built page. That the build puts every file there is the install E2E's to check. */

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "f-assets-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("loadViewerAssets", () => {
  it("reads the listed files with their types, and nothing else", async () => {
    await mkdir(join(dir, "views"));
    for (const name of VIEWER_ASSET_FILES) await writeFile(join(dir, name), `made-up ${name}`);
    await writeFile(join(dir, "routes.js"), "server code");
    const assets = await loadViewerAssets(dir);
    expect([...assets.keys()]).toEqual([...VIEWER_ASSET_FILES]);
    expect(assets.get("views/memory.js")).toEqual({
      body: Buffer.from("made-up views/memory.js"),
      type: "text/javascript; charset=utf-8",
    });
    expect(assets.get("index.html")?.type).toBe("text/html; charset=utf-8");
    expect(assets.get("app.css")?.type).toBe("text/css; charset=utf-8");
  });

  it("leaves out the files that are not there", async () => {
    await writeFile(join(dir, "app.css"), "body {}");
    expect([...(await loadViewerAssets(dir)).keys()]).toEqual(["app.css"]);
  });
});

describe("daemon start", () => {
  // Run from source, the folder beside `wire.ts` holds no built page, so every file is missing.
  it("warns when files of the page are missing", async () => {
    const warnings: { msg: string; fields: LogFields | undefined }[] = [];
    const log: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: (msg, fields) => void warnings.push({ msg, fields }),
      error: () => undefined,
      child: () => log,
    };
    const runtime = await wireDaemon({
      paths: factaPaths({ FACTA_HOME: dir }),
      config: FactaConfigSchema.parse({}),
      log,
      overrides: { store: createMemoryStore(), embedder: createFakeEmbedder() },
    });
    await runtime.close();
    expect(warnings).toEqual([
      { msg: "viewer files are missing; the viewer will not work", fields: { missing: VIEWER_ASSET_FILES.join(", ") } },
    ]);
  });
});
