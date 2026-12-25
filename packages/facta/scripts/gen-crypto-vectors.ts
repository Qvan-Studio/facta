/*
 * Generates test/adapters/crypto-noble/vectors/facta-derivation.json.
 *
 *   bun run --cwd packages/facta crypto:vectors [--force]
 *
 * The file is frozen: a change means every existing recovery phrase derives different keys, so this
 * script refuses to overwrite it unless --force is passed. The phrase is the BIP-39 phrase for
 * all-zero entropy, which is public test data.
 */
import { existsSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deriveRecoveryKeys } from "../src/adapters/crypto-noble/recovery.ts";

const TARGET = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../test/adapters/crypto-noble/vectors/facta-derivation.json",
);
const PHRASE = `${"abandon ".repeat(23)}art`;

function main(): void {
  if (existsSync(TARGET) && !process.argv.includes("--force")) {
    process.stderr.write("refusing to overwrite facta-derivation.json (pass --force)\n");
    process.exit(1);
  }
  const vector = {
    description: "Recovery public keys of the all-zero-entropy BIP-39 test phrase",
    phrase: PHRASE,
    publicKeys: deriveRecoveryKeys(PHRASE).publicKeys,
  };
  writeFileSync(TARGET, `${JSON.stringify(vector, null, 2)}\n`);
  process.stdout.write("wrote facta-derivation.json\n");
}

main();
