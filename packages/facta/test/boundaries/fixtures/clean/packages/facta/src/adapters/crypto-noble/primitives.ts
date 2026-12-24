import { ed25519 } from "@noble/curves/ed25519.js";

export const publicKeyOf = ed25519.getPublicKey;
