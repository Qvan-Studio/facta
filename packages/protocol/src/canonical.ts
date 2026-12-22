/*
 * RFC 8785 (JSON Canonicalization Scheme), written for this package so the relay and every client
 * share one encoder. Property names sort by UTF-16 code units (the default string sort), strings
 * and numbers use ECMAScript's JSON.stringify output, which is the JCS form. Anything JSON cannot
 * hold is an error, never silently dropped: two inputs must not share one encoding.
 */
import { utf8 } from "./encoding.ts";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [k: string]: JsonValue };

export type CanonicalizationErrorCode = "lone-surrogate" | "non-finite-number" | "unsupported-type";

export class CanonicalizationError extends Error {
  readonly code: CanonicalizationErrorCode;

  constructor(code: CanonicalizationErrorCode, message: string) {
    super(message);
    this.name = "CanonicalizationError";
    this.code = code;
  }
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function serializeString(text: string): string {
  // RFC 8785 section 3.2.2.2: a lone surrogate MUST be an error. isWellFormed is ES2024; the
  // regex form works on the ES2023 lib this repo targets.
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
    throw new CanonicalizationError("lone-surrogate", "string contains a lone surrogate");
  }
  return JSON.stringify(text);
}

function serializeNumber(n: number): string {
  if (!Number.isFinite(n)) throw new CanonicalizationError("non-finite-number", `number is not finite: ${n}`);
  return JSON.stringify(n);
}

function serializeObject(obj: Record<string, unknown>): string {
  const members = Object.keys(obj)
    .sort()
    .map((key) => `${serializeString(key)}:${serialize(obj[key])}`);
  return `{${members.join(",")}}`;
}

function serialize(value: unknown): string {
  switch (typeof value) {
    case "string":
      return serializeString(value);
    case "number":
      return serializeNumber(value);
    case "boolean":
      return value ? "true" : "false";
    case "object":
      if (value === null) return "null";
      if (Array.isArray(value)) return `[${Array.from(value, serialize).join(",")}]`;
      if (isPlainObject(value)) return serializeObject(value);
      throw new CanonicalizationError("unsupported-type", "only plain objects can be canonicalized");
    default:
      throw new CanonicalizationError("unsupported-type", `cannot canonicalize a ${typeof value}`);
  }
}

/** The RFC 8785 serialization of `value`. */
export function canonicalize(value: unknown): string {
  return serialize(value);
}

/** utf8(canonicalize(value)): the bytes that get signed. */
export function canonicalBytes(value: unknown): Uint8Array {
  return utf8(canonicalize(value));
}

/** A copy of `obj` without its `signature` field: the object a signature covers. */
export function withoutSignature<T extends { readonly signature: string }>(obj: T): Omit<T, "signature"> {
  const { signature: _signature, ...rest } = obj;
  return rest;
}
