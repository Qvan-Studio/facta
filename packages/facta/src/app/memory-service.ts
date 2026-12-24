import type { MemoryId } from "../core/op/ids.ts";
import type { AppDeps, CallContext } from "./deps.ts";
import { context, type ContextInput, type ContextResult } from "./context.ts";
import { embedPending, type EmbedPendingInput, type EmbedPendingResult } from "./embed-pending.ts";
import type { AppWarning } from "./errors.ts";
import { exportJsonl, type ExportInput } from "./export.ts";
import { forget, type ForgetInput, type ForgetResult } from "./forget.ts";
import { history, type HistoryInput, type HistoryResult } from "./history.ts";
import { pin, type PinInput, type PinResult } from "./pin.ts";
import { promptRecall, type PromptRecallInput, type PromptRecallResult } from "./prompt-recall.ts";
import { recall, type RecallInput, type RecallResult } from "./recall.ts";
import { prune, type PruneResult } from "./prune.ts";
import { remember, rememberExtracted, type ExtractedInput, type RememberInput, type RememberResult } from "./remember.ts";
import { surfaceMemories } from "./touch.ts";
import { update, type UpdateInput, type UpdateResult } from "./update.ts";

export interface MemoryService {
  remember(ctx: CallContext, input: RememberInput): Promise<RememberResult>;
  /** null: a memory the user wrote already covers the fact; nothing was written. */
  rememberExtracted(ctx: CallContext, input: ExtractedInput): Promise<RememberResult | null>;
  update(ctx: CallContext, input: UpdateInput): Promise<UpdateResult>;
  forget(ctx: CallContext, input: ForgetInput): Promise<ForgetResult>;
  pin(ctx: CallContext, input: PinInput): Promise<PinResult>;
  history(ctx: CallContext, input: HistoryInput): Promise<HistoryResult>;
  exportJsonl(ctx: CallContext, input: ExportInput): AsyncGenerator<string>;
  embedPending(input?: EmbedPendingInput): Promise<EmbedPendingResult>;
  recall(ctx: CallContext, input: RecallInput): Promise<RecallResult>;
  context(ctx: CallContext, input: ContextInput): Promise<ContextResult>;
  prune(ctx: CallContext): Promise<PruneResult>;
  promptRecall(input: PromptRecallInput): Promise<PromptRecallResult>;
  /** Records that a hook showed these memories. */
  surface(ids: readonly MemoryId[]): Promise<readonly AppWarning[]>;
}

/** Binds `deps`; no logic. Methods that write under a caller's name take `ctx`, so adapters call them uniformly. */
export function createMemoryService(deps: AppDeps): MemoryService {
  return {
    remember: (ctx, input) => remember(deps, ctx, input),
    rememberExtracted: (ctx, input) => rememberExtracted(deps, ctx, input),
    update: (ctx, input) => update(deps, ctx, input),
    forget: (ctx, input) => forget(deps, ctx, input),
    pin: (ctx, input) => pin(deps, ctx, input),
    history: (ctx, input) => history(deps, ctx, input),
    exportJsonl: (ctx, input) => exportJsonl(deps, ctx, input),
    embedPending: (input) => embedPending(deps, input),
    recall: (ctx, input) => recall(deps, ctx, input),
    context: (ctx, input) => context(deps, ctx, input),
    prune: (ctx) => prune(deps, ctx),
    promptRecall: (input) => promptRecall(deps, input),
    surface: (ids) => surfaceMemories(deps, ids, deps.clock.wallMs()),
  };
}
