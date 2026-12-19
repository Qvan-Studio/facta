// Driver over better-sqlite3 (the native binding is loaded when the first Database is built).
import Database from "better-sqlite3";
import * as sqliteVec from "sqlite-vec";

/** @type {import("../checks.mjs").SpikeDriver} */
export default {
  name: "better-sqlite3",
  open(file) {
    const db = new Database(file);
    return {
      exec: (sql) => {
        db.exec(sql);
      },
      all: (sql, params = []) => db.prepare(sql).all(...params),
      run: (sql, params = []) => {
        db.prepare(sql).run(...params);
      },
      loadVec: () => sqliteVec.load(db),
      close: () => db.close(),
    };
  },
};
