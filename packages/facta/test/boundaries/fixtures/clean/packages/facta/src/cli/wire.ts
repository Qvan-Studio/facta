import { store } from "../adapters/memory/store.ts";

export const cliStore = store;
export const loadRelay = () => import("../../../relay/src/index.ts");
