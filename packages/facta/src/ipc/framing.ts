/*
 * Newline-delimited JSON framing. JSON.stringify never emits a raw newline, so no escaping is
 * needed. The decoder splits on bytes (0x0A never occurs inside a UTF-8 multi-byte sequence), so a
 * character split across chunks is decoded whole, and it buffers at most MAX_FRAME_BYTES.
 */

export const MAX_FRAME_BYTES = 1_048_576;

const NEWLINE = 0x0a;

export class FrameTooLargeError extends Error {
  constructor() {
    super("frame too large");
    this.name = "FrameTooLargeError";
  }
}

export interface FrameDecoder {
  /** Complete lines (without the newline) found so far; empty lines are skipped. Throws
   *  FrameTooLargeError as soon as a line, finished or not, passes the cap. */
  push(chunk: Uint8Array): string[];
}

export function encodeFrame(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

function stripCarriageReturn(line: Buffer): Buffer {
  return line.length > 0 && line[line.length - 1] === 0x0d ? line.subarray(0, line.length - 1) : line;
}

export function createFrameDecoder(maxBytes: number = MAX_FRAME_BYTES): FrameDecoder {
  let pending: Buffer = Buffer.alloc(0);
  return {
    push(chunk) {
      let data = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      const lines: string[] = [];
      for (let end = data.indexOf(NEWLINE); end !== -1; end = data.indexOf(NEWLINE)) {
        const line = stripCarriageReturn(data.subarray(0, end));
        if (line.length > maxBytes) throw new FrameTooLargeError();
        if (line.length > 0) lines.push(line.toString("utf8"));
        data = data.subarray(end + 1);
      }
      if (data.length > maxBytes) throw new FrameTooLargeError();
      pending = Buffer.from(data);
      return lines;
    },
  };
}
