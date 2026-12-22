import type { CallContext } from "../../../app/index.ts";
import {
  HOOK_ROUTES,
  PromptRequestSchema,
  SessionEndRequestSchema,
  SessionStartRequestSchema,
  type ContextResponse,
  type SessionEndRequest,
  type SessionEndResponse,
} from "../../../ipc/hook-api.ts";
import { beforeDeadline } from "../../deadline.ts";
import { isUsableTranscript } from "../../extraction-handoff.ts";
import { MIN_PROMPT_CHARS, PROMPT_DEADLINE_MS, SESSION_START_DEADLINE_MS } from "../../limits.ts";
import { asScope } from "../../scope-context.ts";
import { createSessionInjections, type SessionInjections } from "../../session-injections.ts";
import type { RouteDef, RouteResponse } from "../router.ts";
import type { RouteContext } from "./context.ts";

/*
 * The routes `facta hook` calls. They resolve scopes, enforce deadlines and remember what each
 * session was shown; services select, format and record. The prompt lives only in the request.
 */

const AGENT = "claude-code";
const NO_CONTEXT: ContextResponse = { additionalContext: null };

const answer = (json: ContextResponse): RouteResponse => ({ status: 200, json });

function sessionStartRoute(ctx: RouteContext, injections: SessionInjections): RouteDef<typeof SessionStartRequestSchema> {
  async function load(call: CallContext, cwd: string) {
    const scopes = await ctx.resolveRequestScopes(cwd);
    return ctx.services.context(call, { currentScope: asScope(scopes.currentScope) });
  }
  return {
    method: "POST",
    path: HOOK_ROUTES.sessionStart,
    auth: "token",
    body: SessionStartRequestSchema,
    async handler({ body, signal, log }) {
      // Cleared first: a new session start forgets what the session saw, even if this one is late.
      injections.reset(body.sessionId, []);
      const work = load({ agent: AGENT, sessionId: body.sessionId }, body.cwd);
      const done = await beforeDeadline(work, SESSION_START_DEADLINE_MS, log);
      if (done === null || signal.aborted || done.value.includedIds.length === 0) return answer(NO_CONTEXT);
      injections.reset(body.sessionId, done.value.includedIds);
      return answer({ additionalContext: done.value.text });
    },
  };
}

function promptRoute(ctx: RouteContext, injections: SessionInjections): RouteDef<typeof PromptRequestSchema> {
  async function recall(sessionId: string, cwd: string, prompt: string) {
    const scopes = await ctx.resolveRequestScopes(cwd);
    const currentScope = asScope(scopes.currentScope);
    return ctx.services.promptRecall({ prompt, currentScope, exclude: [...injections.get(sessionId)] });
  }
  return {
    method: "POST",
    path: HOOK_ROUTES.prompt,
    auth: "token",
    body: PromptRequestSchema,
    async handler({ body, signal, log }) {
      if (body.prompt.trim().length < MIN_PROMPT_CHARS) return answer(NO_CONTEXT);
      const started = performance.now();
      const done = await beforeDeadline(recall(body.sessionId, body.cwd, body.prompt), PROMPT_DEADLINE_MS, log);
      // Nothing is shown to a hook that is late or gone, so nothing is recorded as shown.
      if (done === null || signal.aborted || done.value.text === null) return answer(NO_CONTEXT);
      const { ids, text } = done.value;
      injections.add(body.sessionId, ids);
      const left = PROMPT_DEADLINE_MS - (performance.now() - started);
      await beforeDeadline(ctx.services.surface(ids), left, log);
      return answer({ additionalContext: text });
    },
  };
}

async function handOff(ctx: RouteContext, body: SessionEndRequest): Promise<SessionEndResponse> {
  const { repo } = await ctx.resolveRequestScopes(body.cwd);
  if (repo === null) return { queued: false, reason: "not_a_repo" };
  if (!(await isUsableTranscript(body.transcriptPath))) return { queued: false, reason: "invalid_transcript" };
  const outcome = await ctx.runtime.handoff.submit({
    sessionId: body.sessionId,
    transcriptPath: body.transcriptPath,
    repoScope: repo.scope,
    repoRoot: repo.root,
    event: body.event,
    ...(body.reason === undefined ? {} : { reason: body.reason }),
    at: new Date(ctx.runtime.deps.clock.wallMs()).toISOString(),
  });
  return outcome === "queued" ? { queued: true } : { queued: false, reason: "disabled" };
}

function sessionEndRoute(ctx: RouteContext): RouteDef<typeof SessionEndRequestSchema> {
  return {
    method: "POST",
    path: HOOK_ROUTES.sessionEnd,
    auth: "token",
    body: SessionEndRequestSchema,
    async handler({ body }) {
      return { status: 202, json: await handOff(ctx, body) };
    },
  };
}

/** One record of shown memories per server. */
export function hookRoutes(ctx: RouteContext): RouteDef[] {
  const injections = createSessionInjections();
  return [sessionStartRoute(ctx, injections), promptRoute(ctx, injections), sessionEndRoute(ctx)] as RouteDef[];
}
