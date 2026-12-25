import { describe, expect, it } from "vitest";
import { endsInSecretKey, redactSecrets } from "../../src/core/redact.ts";
import { pemBegin } from "./fixtures/fake-secrets.ts";

const LIMIT_MS = 250;
const MIN_LENGTH = 100_000;

/** Hostile inputs, each at least MIN_LENGTH characters. Names say what shape they attack. */
const ADVERSARIAL: readonly (readonly [string, string])[] = [
  ["a long run of one letter", "a".repeat(1e5)],
  ["repeated assignment keys", "password=".repeat(12_000)],
  ["repeated unterminated quoted assignments", 'password="'.repeat(2e4)],
  ["repeated unterminated quoted pass phrases", ('password: "' + "pass phrase ".repeat(3)).repeat(3000)],
  ["one unterminated quoted value over many lines", 'secret="' + "word ".repeat(25_000)],
  ["long dash-separated key", "a-".repeat(5e4)],
  ["repeated BEGIN markers with no END", pemBegin("PRIVATE KEY").repeat(4000)],
  ["repeated BEGIN markers with a bad header", ("-----" + "BEGIN " + "x".repeat(50) + "PRIVATE KEY-----").repeat(2000)],
  ["a long jwt header with no dot", "eyJ" + "a".repeat(1e5)],
  ["repeated jwt starts separated by dashes", "eyJ-".repeat(25_000)],
  ["repeated jwt starts with dot-less long segments", ("eyJ" + "a".repeat(600) + " ").repeat(200)],
  ["repeated Bearer words", "Bearer ".repeat(2e4)],
  ["repeated Bearer with long tokens", ("Bearer " + "a".repeat(4000) + " ").repeat(30)],
  ["repeated Basic words", "Basic ".repeat(2e4)],
  ["a connection string with a long user and no password", "x://" + "a".repeat(1e5) + ":"],
  ["repeated empty-password connection strings", "x://a:".repeat(2e4)],
  ["repeated connection strings with a long password and no @", ("x://a:" + "b".repeat(300) + " ").repeat(400)],
  ["a long sk- run of dashes", "sk-" + "-".repeat(1e5)],
  ["repeated sk- prefixes", "sk-".repeat(4e4)],
  ["repeated ghp_ prefixes", "ghp_".repeat(3e4)],
  ["repeated github_pat_ prefixes with a long tail", ("github" + "_pat_" + "a".repeat(240) + "-").repeat(400)],
  ["repeated xox prefixes", "xoxb-".repeat(2e4)],
  ["repeated slack webhook prefixes", ("https://hooks." + "slack.com/services/" + "a").repeat(4000)],
  ["repeated AKIA prefixes", "AKIA".repeat(3e4)],
  ["a long key with many separators", "k: ".repeat(4e4)],
  ["a long run of equals signs", "token" + "=".repeat(1e5)],
  ["a long run of spaces", "password" + " ".repeat(1e5) + "=x"],
  ["repeated secret-named keys, each the value of the one before", "password: ".repeat(12_000)],
  ["a long run of secret words in one key", "pwd".repeat(4e4)],
  ["a long run of secret words as a value", ("pwd: " + "pwd".repeat(40) + " ").repeat(900)],
  ["repeated keys ending in a secret word", ("a-".repeat(24) + "token: ").repeat(2000)],
  ["a value far behind many spaces", ("password:" + " ".repeat(16) + "\n" + " ".repeat(32) + "\n").repeat(2000)],
  ["a key and a long indented run", ("pwd:\n" + " ".repeat(5000)).repeat(20)],
  ["repeated blank lines before a long token with words after it", ("pwd:\n\n" + "a".repeat(600) + " b\n").repeat(200)],
  ["repeated keys in one long unbroken value", "pwd=".repeat(30_000)],
  ["repeated quoted keys inside quoted values", 'password:"token":"'.repeat(7000)],
  ["a key followed by a long run of emphasis", "password:" + "*".repeat(1e5)],
  ["repeated bold keys", "**password:** ".repeat(8000)],
  ["repeated emphasis around a separator", "password**:** ".repeat(8000)],
  ["repeated keys alone on their lines", "password:\n".repeat(12_000)],
  ["a later-line key candidate with a long name", ("pwd:\n" + "secret".repeat(100) + "\n").repeat(200)],
  ["a later-line key candidate with a long indent below", ("pwd:\n token:\n" + " ".repeat(5000) + "\n").repeat(20)],
  ["a long run of underscores", "_".repeat(1e5)],
  ["repeated underscore and dot key starts", "_.".repeat(5e4)],
  ["repeated underscore-led secret keys", "__token.".repeat(15_000)],
  ["repeated unterminated backtick values", ("pwd:`" + "a".repeat(600) + " ").repeat(200)],
  ["repeated keys, each before a backtick", "password: `".repeat(12_000)],
  ["a backticked value with no end", "password: `" + "a b ".repeat(25_000)],
  ["a backticked value full of inner spaces", ("pwd: `a" + " ".repeat(600) + "` ").repeat(200)],
  ["repeated unterminated bold values", ("pwd: **" + "a*".repeat(300) + " ").repeat(200)],
  ["repeated keys, each before bold", "password: **".repeat(12_000)],
  ["a bold value with no end", "password: **" + "a:".repeat(5e4)],
  ["bold values before many spaces", ("pwd: **abcd**" + " ".repeat(600)).repeat(200)],
  ["a long quoted value with no end", "password" + "=" + '"' + "a".repeat(1e5)],
];

describe("redactSecrets: adversarial input stays linear", () => {
  it.each(ADVERSARIAL)("%s finishes under the time bound", (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(MIN_LENGTH);
    const start = performance.now();
    redactSecrets(input);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(LIMIT_MS);
  });
});

describe("endsInSecretKey: adversarial input stays linear", () => {
  it.each(["pwd".repeat(4e4), "password:" + " ".repeat(1e5) + "x", "token: ".repeat(2e4), "password**".repeat(12_000)])("case %#", (input) => {
    const start = performance.now();
    endsInSecretKey(input);
    expect(performance.now() - start).toBeLessThan(LIMIT_MS);
  });
});
