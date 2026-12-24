/*
 * The credential pattern table behind redactSecrets (docs/design.md, "Op model"). One table, in
 * the order the patterns run: specific shapes first, the generic `assignment` last, so a GitHub
 * token after `token=` is reported as `github_token`.
 *
 * Every regex is linear-time on adversarial input: no nested quantifiers, every repetition
 * bounded, no two variable-length parts that can trade characters while backtracking. A pattern
 * change needs an adversarial case in test/core/redact.redos.test.ts.
 *
 * Example shapes are described in words, never as literals: this file is public and scanned.
 */

export type SecretKind =
  | "private_key"
  | "github_token"
  | "aws_access_key_id"
  | "jwt"
  | "bearer"
  | "basic_auth"
  | "connection_password"
  | "slack_token"
  | "slack_webhook"
  | "stripe_key"
  | "anthropic_key"
  | "openai_key"
  | "google_api_key"
  | "npm_token"
  | "assignment";

export const REDACTION_PREFIX = "[REDACTED:";

export function marker(kind: SecretKind): string {
  return `${REDACTION_PREFIX}${kind}]`;
}

/**
 * A pattern rule. `rewrite` receives the whole match and its capture groups and returns the
 * replacement, or null to leave the match as it is. The regexes carry the `g` flag and are only
 * ever used through String.prototype.replace, which resets `lastIndex`.
 */
export interface PatternRule {
  readonly kind: SecretKind;
  readonly regex: RegExp;
  readonly rewrite: (match: string, groups: readonly string[]) => string | null;
}

const whole =
  (kind: SecretKind) =>
  (): string =>
    marker(kind);

/** Keep everything before the secret value, which is the last `valueLength` characters of `match`. */
const keepPrefix =
  (kind: SecretKind, valueGroup: number) =>
  (match: string, groups: readonly string[]): string =>
    match.slice(0, match.length - (groups[valueGroup] ?? "").length) + marker(kind);

// The words that make a key name a secret. Substring match, deliberately broad: a false positive
// costs a word in a memory, a false negative leaks a credential to every device.
const SECRET_WORD = String.raw`(?i:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credential)`;
const KEY_CHAR = "[A-Za-z0-9_.-]";

// The assignment rule, `key<sep>value`, for secret-named keys only. The lookahead in front of the
// key is what keeps another key from matching: in `config: password: x` a match on `config` would
// consume `password:` as its value, and the real assignment would never be tried.
// Key characters never include ':', '=', quotes or spaces, so key and separator cannot trade
// characters while backtracking.
const KEY = String.raw`\b(?=${KEY_CHAR}{0,59}?${SECRET_WORD})([A-Za-z]${KEY_CHAR}{0,59})`;
// The separator takes an optional closing quote, so `"password": "..."` (JSON) matches. After it
// comes either spaces and at most one line break with its indentation, or a few blank lines when
// the value is quoted or alone on its line: a sentence in a later paragraph is not a value.
const SEPARATOR =
  String.raw`(["']?\s{0,3}[:=]` +
  String.raw`(?:[^\S\r\n]{0,16}(?:\r?\n[^\S\r\n]{0,32})?|\s{0,3}(?=["']|\S{1,512}[^\S\r\n]{0,16}(?![^\r\n]))))`;
// A value is never a marker (idempotence), an environment reference, a placeholder or a mask.
const NOT_A_VALUE = String.raw`(?!\[REDACTED:)(?![$<{*])`;
// Nor is it the next secret-named key, as in `secrets:` above `password: x`.
const SECRET_NAME = `${KEY_CHAR}{0,59}?${SECRET_WORD}${KEY_CHAR}{0,59}`;
const NOT_A_QUOTED_KEY = String.raw`(?!${SECRET_NAME}\3\s{0,3}[:=])`;
const NOT_A_KEY = String.raw`(?!${SECRET_NAME}["']?(?:[^\S\r\n]{1,16}[:=]|[:=](?![^\s"'\x60,;])))`;
// A quoted value runs to its closing quote on the same line and may contain spaces and the other
// quote (pass phrases); an unquoted one stops at whitespace.
const QUOTED = String.raw`(["'])${NOT_A_VALUE}${NOT_A_QUOTED_KEY}((?:(?!\3)[^\n\r\x60]){4,512})\3`;
const UNQUOTED = String.raw`()${NOT_A_VALUE}${NOT_A_KEY}([^\s"'\x60,;]{4,512})`;
// Groups: 1 key, 2 separator, 3 quote (empty when unquoted), 4 value.
const ASSIGNMENT = new RegExp(`${KEY}${SEPARATOR}(?:${QUOTED}|${UNQUOTED})`, "g");

// A secret-named key and separator with nothing after them but spaces and Markdown emphasis.
const KEY_AT_END = new RegExp(String.raw`${SECRET_WORD}${KEY_CHAR}{0,59}["']?\s{0,3}[:=][\s*\x60]{0,8}$`);
const KEY_AT_END_WINDOW = 160; // longer than the longest match, so the test stays constant time

export const endsInSecretKey = (text: string): boolean => KEY_AT_END.test(text.slice(-KEY_AT_END_WINDOW));

/** Private key blocks (row 1) are not a regex: see scanPrivateKeys in redact.ts. */
export const SECRET_PATTERNS: readonly PatternRule[] = [
  // 2. github_token: a gh[pousr] prefix and underscore then 36+ alphanumerics, or github_pat_ then 22+.
  { kind: "github_token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{36,251}|github_pat_[A-Za-z0-9_]{22,251})\b/g, rewrite: whole("github_token") },
  // 3. aws_access_key_id: AKIA, ASIA, ABIA or ACCA then 16 uppercase alphanumerics.
  { kind: "aws_access_key_id", regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g, rewrite: whole("aws_access_key_id") },
  // 4. anthropic_key: sk, dash, ant, dash, then 20+ key characters.
  { kind: "anthropic_key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,250}/g, rewrite: whole("anthropic_key") },
  // 5. openai_key: sk, dash, optional proj/svcacct/admin, then 20+ key characters (not sk-ant-).
  { kind: "openai_key", regex: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,250}/g, rewrite: whole("openai_key") },
  // 6. stripe_key: sk or rk, live or test, then 16+ alphanumerics; or a whsec webhook secret.
  { kind: "stripe_key", regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,247}\b|\bwhsec_[A-Za-z0-9]{16,247}\b/g, rewrite: whole("stripe_key") },
  // 7. slack_token: xox, one of a/b/p/o/s/r, dash, then 10+ alphanumerics and dashes.
  { kind: "slack_token", regex: /\bxox[abposr]-[A-Za-z0-9-]{10,250}/g, rewrite: whole("slack_token") },
  // 8. slack_webhook: the Slack hooks host, /services/, then 20+ path characters.
  { kind: "slack_webhook", regex: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/]{20,200}/g, rewrite: whole("slack_webhook") },
  // 9. google_api_key: AIza then exactly 35 key characters.
  { kind: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/g, rewrite: whole("google_api_key") },
  // 10. npm_token: npm, underscore, then exactly 36 alphanumerics.
  { kind: "npm_token", regex: /\bnpm_[A-Za-z0-9]{36}\b/g, rewrite: whole("npm_token") },
  // 11. jwt: header and payload segments (both start eyJ) and a signature, dot separated.
  // Segment bounds are tighter than the issue's (4096/8192/4096): with a `-` or `_` run the first
  // segment backtracks once per start, so the bound sets the worst case on hostile input.
  { kind: "jwt", regex: /\beyJ[A-Za-z0-9_-]{8,512}\.eyJ[A-Za-z0-9_-]{8,2048}\.[A-Za-z0-9_-]{0,1024}/g, rewrite: whole("jwt") },
  // 12. connection_password: scheme://user:PASSWORD@host. Only the password is replaced.
  {
    kind: "connection_password",
    regex: /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s:/@]{1,256}):((?!\[REDACTED:)[^\s@/]{1,256})@/gi,
    rewrite: (_match, g) => `${g[0] ?? ""}${g[1] ?? ""}:${marker("connection_password")}@`,
  },
  // 13. bearer: the word Bearer (any case), spaces, then a 16+ character token. Only the token is replaced.
  { kind: "bearer", regex: /\b(Bearer)\s{1,5}([A-Za-z0-9._~+/-]{16,4096}=*)/gi, rewrite: keepPrefix("bearer", 1) },
  // 14. basic_auth: the word Basic (any case), spaces, then 16+ base64 characters. Only the credentials are replaced.
  { kind: "basic_auth", regex: /\b(Basic)\s{1,5}([A-Za-z0-9+/]{16,4096}={0,2})/gi, rewrite: keepPrefix("basic_auth", 1) },
  // 15. assignment: a secret-named key, a separator and a value of 4+ characters. Only the value is replaced.
  {
    kind: "assignment",
    regex: ASSIGNMENT,
    rewrite: (_match, g) => {
      const [key = "", sep = "", quote = ""] = g;
      return `${key}${sep}${quote ?? ""}${marker("assignment")}${quote ?? ""}`;
    },
  },
];
