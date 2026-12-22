import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalStack } from "@qvan-studio/facta/eval";

export type OpenEvalStack = (dbPath: string) => Promise<EvalStack>;

interface Opened {
  readonly dir: string;
  readonly stack: EvalStack;
}

/**
 * One eval stack on a fresh database in its own temp directory. The directory is removed by
 * `close`, and also when `load` fails.
 */
export function createTempStack(open: OpenEvalStack) {
  let dir: string | null = null;
  let opened: Opened | null = null;

  async function close(): Promise<void> {
    const stack = opened?.stack;
    const made = dir;
    opened = null;
    dir = null;
    try {
      await stack?.close();
    } finally {
      if (made !== null) await rm(made, { recursive: true, force: true });
    }
  }

  return {
    async load<T>(fill: (stack: EvalStack) => Promise<T>): Promise<T> {
      if (dir !== null) throw new Error("This backend is already loaded");
      dir = await mkdtemp(join(tmpdir(), "facta-eval-"));
      try {
        opened = { dir, stack: await open(join(dir, "facta.db")) };
        return await fill(opened.stack);
      } catch (error) {
        await close();
        throw error;
      }
    },
    stack(): EvalStack {
      if (opened === null) throw new Error("search called before the backend was loaded");
      return opened.stack;
    },
    close,
  };
}
