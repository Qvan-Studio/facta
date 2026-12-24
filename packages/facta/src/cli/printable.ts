/*
 * Text for a terminal. Excerpts and device names can come from another device, so control and
 * direction-override characters are taken out: they could rewrite what the user sees.
 */

const UNPRINTABLE = /[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu;

export const printable = (text: string): string => text.replace(UNPRINTABLE, " ");

const two = (n: number): string => String(n).padStart(2, "0");

/** `YYYY-MM-DD HH:MM` in the local time zone. */
export function localTime(at: string | number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}
