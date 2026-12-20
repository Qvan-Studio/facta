// Driver over node:sqlite. Extension loading needs allowExtension: true at construction.
import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";

/** @type {import("../checks.mjs").SpikeDriver} */
export default {
  name: "node-sqlite",
  open(file) {
    const db = new DatabaseSync(file, { allowExtension: true });
    return {
      exec: (sql) => db.exec(sql),
      all: (sql, params = []) => db.prepare(sql).all(...params),
      run: (sql, params = []) => {
        db.prepare(sql).run(...params);
      },
      loadVec: () => sqliteVec.load(db),
      close: () => db.close(),
    };
  },
};
