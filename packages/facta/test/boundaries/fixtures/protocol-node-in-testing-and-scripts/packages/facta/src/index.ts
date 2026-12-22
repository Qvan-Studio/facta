import { readFileSync } from "node:fs";

// Node built-ins outside the protocol package are not this rule's business.
export const ok = readFileSync;
