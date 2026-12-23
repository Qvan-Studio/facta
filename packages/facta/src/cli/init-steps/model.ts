import type { InitContext, InitStep, StepPlan } from "./contract.ts";

/* The embedding model, the one download Facta needs. */

const MEGABYTE = 1_000_000;

async function plan({ model, paths }: InitContext): Promise<StepPlan> {
  return (await model.check()) === "ok"
    ? { state: "present", detail: "already present" }
    : { state: "change", detail: `download the embedding model (about 111 MB) to ${paths.modelsDir}` };
}

/** One line per file, rewritten only when its percentage moves. */
function reporter(write: (text: string) => void): Parameters<InitContext["model"]["ensure"]>[0] {
  let last = "";
  return ({ file, receivedBytes, totalBytes }) => {
    const percent = totalBytes === 0 ? 100 : Math.floor((receivedBytes / totalBytes) * 100);
    const line = `${file} ${percent}% of ${(totalBytes / MEGABYTE).toFixed(1)} MB`;
    if (line !== last) write(line);
    last = line;
  };
}

async function apply({ model, progress }: InitContext): Promise<void> {
  try {
    await model.ensure(progress === null ? undefined : reporter(progress));
  } catch (error) {
    // The download and hash errors name the URL they failed on.
    if (!(error instanceof Error) || !("url" in error)) throw error;
    throw new Error(`${error.message}\nThe download from ${String(error.url)} failed: run facta init again to retry.`, {
      cause: error,
    });
  } finally {
    progress?.(""); // so that what is printed next starts on a clean line
  }
}

export const model: InitStep = { name: "model", plan, apply };
