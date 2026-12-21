/*
 * Obviously fake credentials, built by concatenation at call time so no literal in this file
 * looks like a real token to a secret scanner (the repository is public and runs gitleaks).
 * Never paste a realistic token here, not even an invalid one.
 */

export const githubToken = (): string => "ghp" + "_" + "x".repeat(36);
export const awsKeyId = (): string => "AKIA" + "X".repeat(16);
export const anthropicKey = (): string => "sk" + "-" + "ant" + "-" + "x".repeat(30);
export const openaiKey = (): string => "sk" + "-" + "proj" + "-" + "x".repeat(30);
export const stripeKey = (): string => "sk" + "_" + "live" + "_" + "x".repeat(24);
export const slackToken = (): string => "xox" + "b-" + "1".repeat(12);
export const slackWebhook = (): string =>
  "https://hooks." + "slack.com/services/" + "T".repeat(9) + "/" + "B".repeat(9) + "/" + "x".repeat(24);
export const googleApiKey = (): string => "AIza" + "x".repeat(35);
export const npmToken = (): string => "npm" + "_" + "x".repeat(36);
export const jwt = (): string => "eyJ" + "a".repeat(10) + "." + "eyJ" + "b".repeat(10) + "." + "c".repeat(10);
export const bearerToken = (): string => "x".repeat(24);
export const basicCredentials = (): string => "A".repeat(20);
export const pemBlock = (): string =>
  [
    "-----" + "BEGIN " + "PRIVATE KEY" + "-----",
    "x".repeat(64),
    "-----" + "END " + "PRIVATE KEY" + "-----",
  ].join("\n");

export const pemBegin = (header: string): string => "-----" + "BEGIN " + header + "-----";

/** One builder per shape; used by the idempotence property and the exhaustive table. */
export const fakeSecretBuilders: readonly (() => string)[] = [
  githubToken,
  awsKeyId,
  anthropicKey,
  openaiKey,
  stripeKey,
  slackToken,
  slackWebhook,
  googleApiKey,
  npmToken,
  jwt,
  () => "Bearer " + bearerToken(),
  () => "Basic " + basicCredentials(),
  () => "postgres://app:" + "hunter22" + "@db.example.test/main",
  () => "password" + "=" + "hunter22",
  pemBlock,
];
