import { ed25519 } from "@noble/curves/ed25519.js";
import { homePath } from "./paths.ts";

export const identity = { ed25519, homePath };
