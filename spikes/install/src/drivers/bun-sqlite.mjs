// Driver over bun:sqlite. On macOS, Bun uses Apple's system SQLite, which has no extension
// support; FACTA_SPIKE_CUSTOM_SQLITE points setCustomSQLite() at a vanilla libsqlite3.dylib.
// On Linux and Windows Bun links its own SQLite and the call does nothing.
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";
import { extractEmbedded, findEmbedded } from "../bun-embedded.mjs";

const customSqlite = process.env.FACTA_SPIKE_CUSTOM_SQLITE;
// In a compiled executable sqlite-vec cannot resolve its platform package, so the loadable library
// is embedded with --asset and extracted to a temp file (a SQLite extension must be a real file).
const embeddedVec = findEmbedded(/sqlite-vec-[a-z0-9-]+\/vec0\.(dylib|so|dll)$/);
const vecPath = embeddedVec ? await extractEmbedded(embeddedVec) : undefined;

/** @type {import("../checks.mjs").SpikeDriver} */
export default {
  name: "bun-sqlite",
  meta: { customSqlite: customSqlite || undefined, vecFrom: vecPath ? "embedded" : "sqlite-vec package" },
  open(file) {
    if (customSqlite) Database.setCustomSQLite(customSqlite);
    const db = new Database(file);
    return {
      exec: (sql) => db.exec(sql),
      all: (sql, params = []) => db.prepare(sql).all(...params),
      run: (sql, params = []) => {
        db.prepare(sql).run(...params);
      },
      loadVec: () => (vecPath ? db.loadExtension(vecPath) : sqliteVec.load(db)),
      close: () => db.close(),
    };
  },
};
