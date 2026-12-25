import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { redactSecrets, type SecretKind } from "../../src/core/redact.ts";
import { fcParams } from "../support/fc.ts";
import {
  anthropicKey,
  awsKeyId,
  basicCredentials,
  bearerToken,
  fakeSecretBuilders,
  githubToken,
  googleApiKey,
  jwt,
  npmToken,
  openaiKey,
  pemBegin,
  pemBlock,
  slackToken,
  slackWebhook,
  stripeKey,
} from "./fixtures/fake-secrets.ts";

const mark = (kind: SecretKind): string => `[REDACTED:${kind}]`;
const around = (secret: string): string => `before ${secret} after`;

interface PositiveRow {
  readonly kind: SecretKind;
  readonly input: string;
  readonly expected: string;
}

const POSITIVE: readonly PositiveRow[] = [
  { kind: "private_key", input: around(pemBlock()), expected: around(mark("private_key")) },
  { kind: "private_key", input: around(pemBegin("RSA PRIVATE KEY") + "\nabc"), expected: `before ${mark("private_key")}` },
  { kind: "github_token", input: around(githubToken()), expected: around(mark("github_token")) },
  { kind: "github_token", input: around("github" + "_pat_" + "x".repeat(30)), expected: around(mark("github_token")) },
  { kind: "aws_access_key_id", input: around(awsKeyId()), expected: around(mark("aws_access_key_id")) },
  { kind: "anthropic_key", input: around(anthropicKey()), expected: around(mark("anthropic_key")) },
  { kind: "openai_key", input: around(openaiKey()), expected: around(mark("openai_key")) },
  { kind: "openai_key", input: around("sk" + "-" + "x".repeat(30)), expected: around(mark("openai_key")) },
  { kind: "stripe_key", input: around(stripeKey()), expected: around(mark("stripe_key")) },
  { kind: "slack_token", input: around(slackToken()), expected: around(mark("slack_token")) },
  { kind: "slack_webhook", input: around(slackWebhook()), expected: around(mark("slack_webhook")) },
  { kind: "google_api_key", input: around(googleApiKey()), expected: around(mark("google_api_key")) },
  { kind: "npm_token", input: around(npmToken()), expected: around(mark("npm_token")) },
  { kind: "jwt", input: around(jwt()), expected: around(mark("jwt")) },
  { kind: "bearer", input: around("Bearer " + bearerToken()), expected: around("Bearer " + mark("bearer")) },
  { kind: "basic_auth", input: around("Basic " + basicCredentials()), expected: around("Basic " + mark("basic_auth")) },
  {
    kind: "connection_password",
    input: around("postgres://app:" + "hunter22" + "@db.example.test/main"),
    expected: around("postgres://app:" + mark("connection_password") + "@db.example.test/main"),
  },
  { kind: "assignment", input: around("password" + "=" + "hunter22"), expected: around("password=" + mark("assignment")) },
  { kind: "assignment", input: "api_key: 'hunter22'", expected: "api_key: '" + mark("assignment") + "'" },
  { kind: "assignment", input: 'AWS_SECRET_ACCESS_KEY="hunter22"', expected: 'AWS_SECRET_ACCESS_KEY="' + mark("assignment") + '"' },
  { kind: "assignment", input: '{"password": "hunter22"}', expected: '{"password": "' + mark("assignment") + '"}' },
  { kind: "assignment", input: 'password: "my pass phrase"', expected: 'password: "' + mark("assignment") + '"' },
  { kind: "assignment", input: "DB_PASSWORD='two words'", expected: "DB_PASSWORD='" + mark("assignment") + "'" },
  { kind: "assignment", input: 'password: "don\'t tell anyone"', expected: 'password: "' + mark("assignment") + '"' },
  { kind: "bearer", input: around("authorization: bearer " + bearerToken()), expected: around("authorization: bearer " + mark("bearer")) },
  { kind: "basic_auth", input: around("BASIC " + basicCredentials()), expected: around("BASIC " + mark("basic_auth")) },
];

const NEGATIVE: readonly { readonly kind: SecretKind; readonly input: string }[] = [
  { kind: "private_key", input: around(pemBegin("CERTIFICATE") + "\nabc") },
  { kind: "private_key", input: around("-----" + "BEGIN " + "x".repeat(60) + "PRIVATE KEY" + "-----") },
  { kind: "github_token", input: around("ghp" + "_" + "x".repeat(35)) },
  { kind: "aws_access_key_id", input: around("AKIA" + "X".repeat(15)) },
  { kind: "anthropic_key", input: around("sk" + "-" + "ant" + "-" + "x".repeat(10)) },
  { kind: "openai_key", input: around("sk" + "-" + "x".repeat(10)) },
  { kind: "stripe_key", input: around("sk" + "_" + "live" + "_" + "x".repeat(10)) },
  { kind: "slack_token", input: around("xox" + "b-" + "1".repeat(5)) },
  { kind: "slack_webhook", input: around("https://hooks." + "slack.com/services/" + "T".repeat(5)) },
  { kind: "google_api_key", input: around("AIza" + "x".repeat(34)) },
  { kind: "npm_token", input: around("npm" + "_" + "x".repeat(35)) },
  { kind: "jwt", input: around("eyJ" + "a".repeat(5) + "." + "eyJ" + "b".repeat(5) + "." + "c") },
  { kind: "bearer", input: around("Bearer " + "x".repeat(10)) },
  { kind: "basic_auth", input: around("Basic " + "x".repeat(10)) },
  { kind: "connection_password", input: around("postgres://app@db.example.test/main") },
  { kind: "assignment", input: around("password" + "=" + "abc") },
  { kind: "assignment", input: around("password" + "=" + "${DB_PASSWORD}") },
  { kind: "assignment", input: around("password" + "=" + "$DB_PASSWORD") },
  { kind: "assignment", input: around("password" + ": " + "<your-token>") },
  { kind: "assignment", input: around("token" + "=" + "{TOKEN}") },
  { kind: "assignment", input: around("password" + "=" + "****") },
  { kind: "assignment", input: around("username" + "=" + "hunter22") },
];

describe("redactSecrets: positive cases", () => {
  it.each(POSITIVE)("redacts $kind: $input", ({ kind, input, expected }) => {
    const result = redactSecrets(input);
    expect(result.text).toBe(expected);
    expect(result.redactions).toEqual([{ kind, count: 1 }]);
  });

  it("covers every secret kind with at least one positive row", () => {
    const kinds = new Set(POSITIVE.map((r) => r.kind));
    expect(kinds.size).toBe(15);
  });
});

describe("redactSecrets: negative near-misses", () => {
  it.each(NEGATIVE)("leaves a near-miss for $kind alone: $input", ({ input }) => {
    expect(redactSecrets(input)).toEqual({ text: input, redactions: [] });
  });

  it("covers every secret kind with at least one negative row", () => {
    expect(new Set(NEGATIVE.map((r) => r.kind)).size).toBe(15);
  });
});

// Made up, and built by concatenation so no scanner reads it as a credential.
const PHRASE = ["correct", "horse", "made", "up"].join("-");

describe("redactSecrets: what stands around an assignment", () => {
  const hidden = mark("assignment");

  it.each([
    ["a parent key on the line before", `config:\npassword: ${PHRASE}`, `config:\npassword: ${hidden}`],
    ["two-space YAML", `db:\n  password: ${PHRASE}`, `db:\n  password: ${hidden}`],
    ["a word ending in a colon", `Here it is: password: ${PHRASE}`, `Here it is: password: ${hidden}`],
    ["nested parents", `app:\n  database:\n    password: ${PHRASE}`, `app:\n  database:\n    password: ${hidden}`],
    ["a secret-named parent", `secrets:\n  password: ${PHRASE}`, `secrets:\n  password: ${hidden}`],
    ["a secret-named parent and a spaced separator", `credentials:\n  password = ${PHRASE}`, `credentials:\n  password = ${hidden}`],
    ["a quoted key under a secret-named parent", `credentials:\n  "password": "${PHRASE}"`, `credentials:\n  "password": "${hidden}"`],
    ["an indented value on the next line", `password:\n    ${PHRASE}\nnext`, `password:\n    ${hidden}\nnext`],
    ["a CRLF before the value", `password:\r\n\t${PHRASE}`, `password:\r\n\t${hidden}`],
    ["several spaces before the value", `password:        ${PHRASE}`, `password:        ${hidden}`],
    ["a value alone on its line after a blank line", `password:\n\n${PHRASE}\n`, `password:\n\n${hidden}\n`],
    ["a quoted value after a blank line", `password:\n\n"${PHRASE} and more" it says`, `password:\n\n"${hidden}" it says`],
  ])("redacts the value after %s", (_name, input, expected) => {
    expect(redactSecrets(input).text).toBe(expected);
    expect(redactSecrets(expected)).toEqual({ text: expected, redactions: [] });
  });

  it.each([
    "Set the password:\n\nThen restart the service and check the logs.",
    "## Rotating the token:\n\nAsk whoever is on call, then redeploy.",
    "secret:\r\n\r\nNothing here is filled in yet.",
    "config: the file\nhost: example.test\nnote: see below",
    "The token budget: a few thousand words.\nReason: the model is small.",
    "function open(path: string,    mode: number): void {}",
  ])("leaves ordinary text as it is: %s", (input) => {
    expect(redactSecrets(input)).toEqual({ text: input, redactions: [] });
  });
});

describe("redactSecrets: a value that looks like a key", () => {
  const hidden = mark("assignment");
  // Made up, and built by concatenation so no scanner reads them as credentials.
  const PADDED = ["MySecret", "Password="].join("");
  const BASE64 = ["bWFkZS11cC", "pwd", "dmFsdWU="].join("");
  const DASHED = ["my", "secret", "phrase:"].join("-");

  it.each([
    ["ends in =", `password: ${PADDED}`, `password: ${hidden}`],
    ["is padded base64 holding a secret word", `password: ${BASE64}`, `password: ${hidden}`],
    ["ends in = after an = separator", `password=${PADDED}`, `password=${hidden}`],
    ["ends in : with words after it", `password: ${DASHED} use it`, `password: ${hidden} use it`],
    ["ends in = with a word after it, hiding both", `password: ${PADDED} extra-word`, `password: ${hidden} ${hidden}`],
    ["is a key with a value on the same line, hiding both", `password: token: ${PHRASE}`, `password: ${hidden} ${hidden}`],
    ["is followed by a spaced separator", `password: token : ${PHRASE}`, `password: ${hidden} : ${hidden}`],
    ["is a quoted key on the same line", `secret: "password": "${PHRASE}"`, `secret: "${hidden}": "${hidden}"`],
    ["is alone on a later line", `password:\n${PADDED}`, `password:\n${hidden}`],
    ["is on a later line before a short word", `password:\n${DASHED} use it`, `password:\n${hidden} use it`],
    ["is on a later line above an unindented one", `password:\ntoken:\n${PHRASE}`, `password:\n${hidden}\n${hidden}`],
    ["is on a later line before a quote that is not its own", `password:\n"token: ab" it says`, `password:\n"${hidden}" it says`],
    ["shares its line with the separator", `password\n: ${PADDED} extra-word`, `password\n: ${hidden} ${hidden}`],
    ["ends in = on a later line, with words after it", `password:\n${BASE64} and-more`, `password:\n${hidden} ${hidden}`],
    ["is above a line indented no further", `secrets:\n  token:\n  ${PHRASE}`, `secrets:\n  ${hidden}\n  ${hidden}`],
    ["is quoted and does not close its quote after the name", `password:\n"token : abcd efgh"`, `password:\n"${hidden}"`],
    ["follows a bold key", `**Password:** ${PHRASE}`, `**Password:** ${hidden}`],
    ["follows a bold key with the colon outside", `**Password**: ${PHRASE}`, `**Password**: ${hidden}`],
  ])("redacts a candidate that %s", (_name, input, expected) => {
    expect(redactSecrets(input).text).toBe(expected);
    expect(redactSecrets(expected)).toEqual({ text: expected, redactions: [] });
  });

  it.each([
    `secrets:\n  password:\n    ${PHRASE}`,
    `secrets:\n  password: ${mark("assignment")}`,
    `secrets:\n  password: \${DB_PASSWORD}`,
  ])("keeps a key on a later line that has its own value: %s", (input) => {
    expect(redactSecrets(input).text).toContain("password:");
    expect(redactSecrets(input).text).not.toContain(PHRASE);
  });

  it.each([`secrets:\npassword = ${PHRASE}`, `secrets:\n"password": "${PHRASE}"`, `secrets:\npassword="${PHRASE}"`])(
    "reads a later line as a key with its own value: %s",
    (input) => {
      expect(redactSecrets(input).text).toBe(input.replace(PHRASE, hidden));
    },
  );

  it("counts overlapping values once", () => {
    expect(redactSecrets(`password: token=${PHRASE}`).redactions).toEqual([{ kind: "assignment", count: 1 }]);
  });
});

describe("redactSecrets: counting and ordering", () => {
  it("counts two secrets of the same kind", () => {
    const result = redactSecrets(`${githubToken()} and ${githubToken()}`);
    expect(result.text).toBe(`${mark("github_token")} and ${mark("github_token")}`);
    expect(result.redactions).toEqual([{ kind: "github_token", count: 2 }]);
  });

  it("sorts mixed kinds by kind", () => {
    const result = redactSecrets(`${npmToken()} ${awsKeyId()} ${githubToken()}`);
    expect(result.redactions).toEqual([
      { kind: "aws_access_key_id", count: 1 },
      { kind: "github_token", count: 1 },
      { kind: "npm_token", count: 1 },
    ]);
  });

  it("lets the specific kind win over the generic assignment", () => {
    const result = redactSecrets("token" + "=" + githubToken());
    expect(result.text).toBe("token=" + mark("github_token"));
    expect(result.redactions).toEqual([{ kind: "github_token", count: 1 }]);
  });

  it("keeps the key and redacts only the value of an assignment", () => {
    expect(redactSecrets("password" + "=" + "hunter22").text).toBe("password=[REDACTED:assignment]");
  });

  it("keeps scheme, user and host of a connection string", () => {
    const text = redactSecrets("mysql://root:" + "hunter22" + "@db.example.test:3306/app").text;
    expect(text).toBe("mysql://root:[REDACTED:connection_password]@db.example.test:3306/app");
  });

  it("redacts an unterminated private key to the end of the text", () => {
    const result = redactSecrets("a\n" + pemBegin("OPENSSH PRIVATE KEY") + "\nzzz\nmore text");
    expect(result.text).toBe("a\n" + mark("private_key"));
  });

  it("counts several private key blocks", () => {
    const result = redactSecrets(`${pemBlock()}\nmiddle\n${pemBlock()}`);
    expect(result.text).toBe(`${mark("private_key")}\nmiddle\n${mark("private_key")}`);
    expect(result.redactions).toEqual([{ kind: "private_key", count: 2 }]);
  });

  it("never puts secret text in redactions", () => {
    const secret = githubToken();
    expect(JSON.stringify(redactSecrets(`x ${secret}`).redactions)).not.toContain(secret);
  });

  it("returns an empty string unchanged", () => {
    expect(redactSecrets("")).toEqual({ text: "", redactions: [] });
  });

  it("returns text without secrets identical", () => {
    const text = "Use pnpm in this repo.\nThe token budget is 4000 words; see docs.";
    expect(redactSecrets(text)).toEqual({ text, redactions: [] });
  });
});

describe("redactSecrets: idempotence", () => {
  it.each([...POSITIVE])("a second pass changes nothing for $kind: $input", ({ input }) => {
    const once = redactSecrets(input).text;
    expect(redactSecrets(once)).toEqual({ text: once, redactions: [] });
  });

  it("holds for generated text mixed with fake secrets and delimiters", async () => {
    const fragment = fc.oneof(
      fc.string(),
      fc.constantFrom(...fakeSecretBuilders.map((build) => build())),
      fc.constantFrom("password=", "token: ", "Bearer ", "Basic ", "://", ":", "@", '"', "'", "eyJ", "sk-", "[REDACTED:"),
      fc.constantFrom("\n", "\n\n", "    ", "config:", "secrets:", "password:\n\n"),
      fc.constantFrom("password:", "\n  token:", "**Password:**", "**", "=", "pwd"),
      fc.constantFrom("`", "_token:", "__secret__=", ": **", ":** "),
    );
    await fc.assert(
      fc.property(fc.array(fragment, { maxLength: 12 }), (parts) => {
        const once = redactSecrets(parts.join(" ")).text;
        expect(redactSecrets(once)).toEqual({ text: once, redactions: [] });
      }),
      fcParams(),
    );
  });
});
