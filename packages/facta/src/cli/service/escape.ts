/* The quoting of the three definition formats. */

const XML_ENTITIES: Readonly<Record<string, string>> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const XML_CHARS: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(XML_ENTITIES).map(([char, entity]) => [entity, char]));

export const escapeXml = (text: string): string => text.replace(/[&<>"']/g, (char) => XML_ENTITIES[char] as string);

export const unescapeXml = (text: string): string => text.replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_CHARS[entity] as string);

/** A quoted word of a unit file: C escapes, and `%%` because `%` starts a specifier. */
export function systemdQuote(text: string): string {
  if (/[\r\n]/.test(text)) throw new Error(`${JSON.stringify(text)} has a line break, which a unit file cannot hold`);
  return `"${text.replace(/[\\"]/g, "\\$&").replaceAll("%", "%%")}"`;
}

/** The text of what stood between the quotes. */
export const systemdUnquote = (quoted: string): string => quoted.replaceAll("%%", "%").replace(/\\(.)/g, "$1");

const BOM = "\uFEFF";

/** How Task Scheduler exports its XML. */
export const encodeUtf16Le = (text: string): Uint8Array => Buffer.from(`${BOM}${text}`, "utf16le");

export function decodeText(bytes: Uint8Array): string {
  const buffer = Buffer.from(bytes);
  return buffer[0] === 0xff && buffer[1] === 0xfe ? buffer.toString("utf16le").slice(BOM.length) : buffer.toString("utf8");
}
