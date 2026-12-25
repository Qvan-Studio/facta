import { createNobleCrypto } from "../../../src/adapters/crypto-noble/index.ts";

/* A child process for key-write.test.ts: waits for the word, then adds epochs and prints their ids. */

const [factaHome = "", count = "0"] = process.argv.slice(2);
const crypto = createNobleCrypto({ factaHome });
process.stdout.write("ready\n");
await new Promise((resolve) => process.stdin.once("data", resolve));
const ids: string[] = [];
for (let i = 0; i < Number(count); i++) ids.push(await crypto.createEpoch());
process.stdout.write(JSON.stringify(ids));
process.stdin.destroy();
