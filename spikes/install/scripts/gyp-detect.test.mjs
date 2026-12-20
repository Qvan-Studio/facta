// Run with: node --test scripts/gyp-detect.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { looksCompiledFromSource } from "./gyp-detect.mjs";

const yes = [
  "gyp info it worked if it ends with ok",
  "gyp http GET https://nodejs.org/download/release/v26.0.0/node-v26.0.0-headers.tar.gz",
  "gyp warn EACCES current user does not have permission",
  "gyp ERR! build error",
  "gyp verb command rebuild []",
  "npm error gyp ERR! build error",
  "npm warn gyp info using node-gyp@12.0.0",
  "npm info run better-sqlite3@13.2.0 install { code: 0 } gyp info ok",
  "2026-12-19T10:00:00.000Z gyp info spawn make",
  "[better-sqlite3] gyp info it worked if it ends with ok",
  "first line\nnpm error gyp ERR! stack Error: not found\nlast line",
];
const no = [
  "> prebuild-install || node-gyp rebuild --release",
  "> better-sqlite3@13.2.0 install /tmp/x\n> prebuild-install || node-gyp rebuild --release\n\nprebuild-install info looking for cached prebuild",
  "npm warn Unknown user config \"auto-install-peers\"",
  "added 45 packages",
  "",
];

for (const line of yes) test(`detects ${JSON.stringify(line)}`, () => assert.equal(looksCompiledFromSource(line), true));
for (const line of no) test(`ignores ${JSON.stringify(line)}`, () => assert.equal(looksCompiledFromSource(line), false));
