// Driver over bun:sqlite. On macOS, Bun uses Apple's system SQLite, which has no extension
// support; FACTA_SPIKE_CUSTOM_SQLITE points setCustomSQLite() at a vanilla libsqlite3.dylib.
// On Linux and Windows Bun links its own SQLite and the call does nothing.
import { Database } from "bun:sqlite";
import * as sqliteVec from "sqlite-vec";

const customSqlite = process.env.FACTA_SPIKE_CUSTOM_SQLITE;
// Inside a compiled executable sqlite-vec cannot find its platform package (no node_modules in the
// virtual filesystem), so the workflow resolves the loadable path outside the binary and passes it in.
const vecPath = process.env.FACTA_SPIKE_VEC_PATH;

/** @type {import("../checks.mjs").SpikeDriver} */
export default {
  name: "bun-sqlite",
  meta: { customSqlite: customSqlite || undefined, vecPathFromEnv: Boolean(vecPath) },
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
