import { redactSecrets } from "../redact.ts";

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
export const redactForSending = (raw: string): string => redactSecrets(toOneLine(redactSecrets(raw).text)).text;
