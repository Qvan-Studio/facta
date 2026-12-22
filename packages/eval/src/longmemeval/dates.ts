const DATE_PATTERN = /^(\d{4})\/(\d{2})\/(\d{2}) \([A-Za-z]{3}\) (\d{2}):(\d{2})$/;

/** Reads a LongMemEval date such as "2023/04/10 (Mon) 23:07" as UTC and returns an ISO string. */
export function parseLongMemEvalDate(input: string): string {
  const match = DATE_PATTERN.exec(input);
  if (match === null) throw new Error(`Invalid LongMemEval date: ${JSON.stringify(input)}`);
  const [year, month, day, hour, minute] = match.slice(1).map(Number) as [number, number, number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  const roundTrips =
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute;
  if (!roundTrips) throw new Error(`Invalid LongMemEval date: ${JSON.stringify(input)}`);
  return date.toISOString();
}
