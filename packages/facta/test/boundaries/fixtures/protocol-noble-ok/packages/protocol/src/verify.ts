import { ed25519 } from "@noble/curves/ed25519.js";

export const verify = ed25519.verify;
