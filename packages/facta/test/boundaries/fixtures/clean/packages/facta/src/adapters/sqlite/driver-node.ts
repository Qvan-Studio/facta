import { DatabaseSync } from "node:sqlite";
import * as sqliteVec from "sqlite-vec";

export const driver = { DatabaseSync, sqliteVec };
