import { endsInSecretKey, redactBeforeJoin, redactSecrets } from "../redact.ts";

/*
 * The form in which transcript text leaves the machine: one line, with no closing transcript tag.
 * The redactor's patterns depend on what stands between a key and its value, so a secret it misses
 * in the raw text can be one it recognises after the collapse. Pure.
 */

const WHITESPACE_RUN = /\s+/g; // one run at a time: `\s*[\r\n]\s*` is quadratic on long runs
const LINE_BREAK = /[\r\n\u2028\u2029]/;
const CLOSING_TAG = /<\/transcript>/gi;

export const toOneLine = (text: string): string =>
  text.replace(WHITESPACE_RUN, (run) => (LINE_BREAK.test(run) ? " " : run)).replace(CLOSING_TAG, "</ transcript>");

/**
 * Redacts the raw text (a PEM block is read line by line), then the form that is sent. Run it
 * before slicing: a cut through a value can leave a part that no pattern matches.
 */
export const redactForSending = (raw: string): string => redactSecrets(toOneLine(redactBeforeJoin(raw))).text;

const EMPHASIS_AT_START = /^[\s*`]*/;
// On the line before, as the entry before it was: a key with its own value keeps its name.
const ANY_SECRET_KEY = "password:\n";

/** `text` redacted as the value of a secret-named key that stands just before it. */
function redactAsValue(text: string): string {
  const lead = EMPHASIS_AT_START.exec(text)?.[0] ?? "";
  return lead + redactBeforeJoin(ANY_SECRET_KEY + text.slice(lead.length)).slice(ANY_SECRET_KEY.length);
}

/**
 * Every entry in the form in which it is sent. A key can end one entry and its value start the
 * next ("I need the password:", then the reply), where no pattern sees both: the start of that
 * next entry is redacted as the key's value. Run it over the whole session before slicing and
 * before dropping entries already extracted, so neither can separate the two.
 */
export function redactEntries<T extends { readonly text: string }>(entries: readonly T[]): readonly T[] {
  // The narrow rule first, for every entry: a wider match can take in the key that ends an entry.
  const joined = entries.map((entry) => redactBeforeJoin(toOneLine(redactBeforeJoin(entry.text))));
  // Asked of the text before this step: an entry can be both a value and the next key.
  return entries.map((entry, i) => {
    const own = joined[i] ?? "";
    const value = endsInSecretKey(joined[i - 1] ?? "") ? redactAsValue(own) : own;
    return { ...entry, text: redactSecrets(value).text };
  });
}
