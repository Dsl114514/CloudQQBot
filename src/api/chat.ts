/**
 * The console's conversation endpoint.
 *
 * WHAT THIS FILE USED TO BE. It was the OpenAI-compatible surface: `POST /v1/chat/completions`, a
 * streaming SSE encoder, a 428 `pow_required` payload that told external callers how to solve a
 * challenge themselves, and a model list. That entire surface existed for callers outside the
 * deployment — API clients and the `scripts/chat.mjs` driver — and both are gone. The QQ bot reached
 * this file too, but only to borrow its generation core, which has since moved to
 * `src/upstream/turn.ts` where it belongs.
 *
 * WHAT REMAINS is one thing: the workbench. It is the console page that talks to the model directly,
 * and it is a caller of the deployment, not an operator of it. It is therefore gated by the same admin
 * password as every other `/admin/*` route, and it does not need a proof-of-work header — the Worker
 * solves its own challenge, exactly as it does for QQ.
 *
 * TWO PROPERTIES ARE DELIBERATELY PRESERVED:
 *
 *   1. Workbench turns produce CALL LOG ROWS. The audit view is a deliverable, and a console message
 *      that leaves no trace would make the record lie by omission about what the deployment did.
 *   2. Threads are managed server-side under `workbench:<session>`, so refreshing the page does not
 *      lose context — a bug this project already fixed once.
 */

import type { Env } from '../types';
import { writeCallLog } from '../db/store';
import { decideSession, getSession, recordTurn, clearSession } from '../qq/session';
import { obtainPowHeader } from '../upstream/pow';
import { completeWithDegradation } from '../upstream/complete';
import {
  NoSessionTokenError,
  requireUpstream,
  runTurnOutcome,
  statusForUpstreamError,
  type TurnRequest,
} from '../upstream/turn';
import { modesFromModel, parseModes } from '../deepseek/modes';

/**
 * Where a call came from.
 *
 * TWO VALUES, NOT THREE. The third was `access_key`, for `/v1` callers holding a long-lived key. With
 * that endpoint deleted there is no such caller, and keeping the value would mean every future reader
 * has to work out whether it can still occur. Old D1 rows keep the string; nothing new writes it.
 */
export type Origin = 'qq' | 'workbench';

export interface ChatRequest {
  model?: string;
  /** One user message. The console sends text, not a message array — there is no client protocol here. */
  content: string;
  /** Managed thread key. Omitted starts a fresh thread and keeps nothing. */
  sessionKey?: string;
  /** Explicit thread pin, for the status panel's "continue this one" case. */
  sessionId?: string;
  parentMessageId?: string | null;
  thinking?: boolean;
  search?: boolean;
}

export interface ChatResult {
  ok: boolean;
  text: string;
  sessionId: string | null;
  messageId: string | null;
  error: string | null;
  discardedThread: boolean;
  /** Which ladder stage produced the reply. Useful when the first stage failed silently. */
  stage: string;
}

/** Rough token estimate. Upstream reports real usage only on non-stream responses. */
export const estimateTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));

/**
 * Answer one console turn.
 *
 * Logging happens here rather than in the caller because this is the boundary where a turn either
 * becomes a call log row or silently does not. It runs on both paths: a failure is the row an operator
 * most needs.
 */
export async function handleWorkbenchChat(env: Env, request: ChatRequest): Promise<ChatResult> {
  const started = Date.now();
  const model = request.model || 'deepseek-web';

  // Modes resolve in the same precedence order as QQ: an explicit field wins, then the model name, then
  // a leading directive in the text. Sharing the resolver keeps the two channels from drifting.
  const fromModel = modesFromModel(request.model);
  const directive = parseModes(request.content, {});
  const thinking = request.thinking ?? (fromModel.thinking || directive.thinking);
  const search = request.search ?? (fromModel.search || directive.search);

  // The directive is stripped from what the model sees, so it is not asked to answer the word "/think".
  const prompt = directive.directives.length > 0 ? directive.prompt : request.content;

  const managedKey = request.sessionKey ? `workbench:${request.sessionKey}` : null;
  let previous = null as Awaited<ReturnType<typeof getSession>>;
  let day = '';
  let sessionId = request.sessionId;
  let parentMessageId = request.parentMessageId ?? null;

  if (managedKey && !request.sessionId) {
    const decision = await decideSession(env, managedKey);
    day = decision.day;
    if (decision.sessionId) {
      previous = await getSession(env, managedKey);
      sessionId = decision.sessionId;
      parentMessageId = decision.parentMessageId;
    }
  }

  const turn: TurnRequest = { model, prompt, sessionId, parentMessageId, thinking, search };

  const log = (result: ChatResult) =>
    writeCallLog(env.DB, {
      origin: 'workbench',
      originRef: managedKey ?? 'workbench',
      model,
      promptTokens: estimateTokens(prompt),
      completionTokens: estimateTokens(result.text),
      latencyMs: Date.now() - started,
      status: result.ok ? 200 : 502,
      error: result.error,
      requestBody: {
        content: request.content.slice(0, 2000),
        thinking,
        search,
        sessionKey: request.sessionKey ?? null,
        stage: result.stage,
        discardedThread: result.discardedThread,
      },
      responseBody: { text: result.text, deepseek_session_id: result.sessionId, deepseek_message_id: result.messageId },
    });

  if (!prompt.trim()) {
    const result: ChatResult = {
      ok: false,
      text: '',
      sessionId: null,
      messageId: null,
      error: 'content must not be empty',
      discardedThread: false,
      stage: 'none',
    };
    await log(result);
    return result;
  }

  try {
    const cfg = await requireUpstream(env);

    const degraded = await completeWithDegradation(
      turn,
      async (body) => {
        // A solution is single-use (ADR-0008), so every attempt solves its own challenge.
        const pow = await obtainPowHeader(env);
        if (!pow.ok) {
          return { ok: false, text: '', sessionId: null, messageId: null, error: pow.reason };
        }
        return runTurnOutcome(cfg, body, pow.header);
      },
      async () => {
        if (managedKey) await clearSession(env, managedKey);
      },
    );

    const result: ChatResult = {
      ok: Boolean(degraded.reply),
      text: degraded.reply,
      sessionId: degraded.sessionId,
      messageId: degraded.messageId,
      error: degraded.reply ? null : degraded.error,
      discardedThread: degraded.discardedThread,
      stage: degraded.stage,
    };

    // Recorded only on success, and never carrying a discarded session forward.
    if (managedKey && result.ok && result.sessionId) {
      await recordTurn(env, managedKey, {
        sessionId: result.sessionId,
        messageId: result.messageId,
        day,
        previous,
      });
    }

    await log(result);
    return result;
  } catch (e) {
    const result: ChatResult = {
      ok: false,
      text: '',
      sessionId: null,
      messageId: null,
      error: e instanceof Error ? e.message : String(e),
      discardedThread: false,
      stage: 'error',
    };
    await log(result);
    // The status is carried for the caller to use; the result itself stays uniform.
    Object.defineProperty(result, 'status', { value: statusForUpstreamError(e), enumerable: false });
    return result;
  }
}

/** The HTTP status a result should be reported with. */
export function statusForResult(result: ChatResult, thrown?: unknown): number {
  if (thrown) return statusForUpstreamError(thrown);
  if (result.ok) return 200;
  return result.error && /No DeepSeek session token/i.test(result.error) ? 503 : 502;
}

export { NoSessionTokenError };
