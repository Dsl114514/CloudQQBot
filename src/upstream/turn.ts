/**
 * One upstream turn: prompt in, text out, thread pointer back.
 *
 * THIS IS THE GENERATION CORE, and it is deliberately the smallest thing that can be reused.
 *
 * It used to be buried in `api/openai.ts`, wrapped in an OpenAI-shaped request and an OpenAI-shaped
 * response. That wrapping was correct while `/v1` existed: an OpenAI client sends `messages` and
 * expects `choices[0].message.content`. Both of those callers are gone now, and the QQ bot was paying
 * for the wrapper twice — it built a `ChatCompletionRequest` and then dug the answer back out of a
 * `chat.completion` object, so every turn crossed a contract that existed only to be crossed back.
 *
 * What remains is the part that talks to the upstream: create a session when there is none, stream the
 * completion, accumulate the text, report the message id that the NEXT turn must send as its parent.
 *
 * NOTHING HERE KNOWS ABOUT OPENAI, QQ, OR HTTP. That is the point: it is the layer both callers sit on.
 */

import type { Env } from '../types';
import {
  createChatSession,
  streamCompletion,
  type DeepSeekConfig,
  SessionExpiredError,
  UpstreamError,
  UpstreamHintError,
} from '../deepseek/client';
import { resolveSessionToken } from '../db/store';

/** The upstream request, in upstream terms rather than in any client's terms. */
export interface TurnRequest {
  /** Which model was asked for. Only `deepseek-web`-family names are meaningful here. */
  model?: string;
  /** The flattened prompt. Roles are collapsed by the caller, not here. */
  prompt: string;
  /** Continue this upstream conversation. Omitted starts a new one. */
  sessionId?: string;
  /**
   * The previous turn's message id.
   *
   * BOTH this and `sessionId` are required to continue a thread. Measured: a session id alone loses the
   * conversation (ADR-0011), which looks exactly like the model having a bad memory.
   */
  parentMessageId?: string | null;
  /** Enable reasoning for this turn. */
  thinking?: boolean;
  /** Enable web search for this turn. */
  search?: boolean;
}

export interface TurnOutcome {
  ok: boolean;
  text: string;
  sessionId: string | null;
  messageId: string | null;
  error: string | null;
}

/** The upstream connection parameters, from the environment. */
export function upstreamConfig(env: Env, sessionToken: string): DeepSeekConfig {
  return {
    baseUrl: env.DEEPSEEK_API_BASE || 'https://chat.deepseek.com',
    sessionToken,
    timeoutMs: Number(env.UPSTREAM_TIMEOUT_MS || 30000),
  };
}

/** A missing session token, as a typed failure rather than a thrown string. */
export class NoSessionTokenError extends Error {
  constructor() {
    super(
      'No DeepSeek session token configured. Set the DEEPSEEK_SESSION_TOKEN secret, or paste a fresh ' +
        'userToken in /admin. It expires after roughly 6 hours.',
    );
    this.name = 'NoSessionTokenError';
  }
}

/** Resolve the token and the config together, or throw `NoSessionTokenError`. */
export async function requireUpstream(env: Env): Promise<DeepSeekConfig> {
  const token = await resolveSessionToken(env);
  if (!token) throw new NoSessionTokenError();
  return upstreamConfig(env, token);
}

/**
 * Drive one turn all the way through upstream.
 *
 * Streaming is always used, even when the caller wants the whole answer at once: the upstream only
 * offers a stream, so a non-streaming shape is accumulated here rather than pretended upstream.
 *
 * `onDelta` receives the accumulated text so far, not the newest fragment. That is what a streaming
 * caller actually needs — it computes the addition by diffing — and it avoids a second buffer here.
 */
export async function runTurn(
  cfg: DeepSeekConfig,
  request: TurnRequest,
  powHeader: string,
  onDelta?: (text: string, messageId: string | null) => void,
): Promise<{ text: string; sessionId: string; messageId: string | null }> {
  const sessionId = request.sessionId || (await createChatSession(cfg));
  let text = '';
  let messageId: string | null = null;

  for await (const delta of streamCompletion(cfg, {
    chatSessionId: sessionId,
    prompt: request.prompt,
    parentMessageId: request.parentMessageId ?? null,
    powHeader,
    thinkingEnabled: request.thinking,
    searchEnabled: request.search,
  })) {
    text += delta.text;
    if (delta.messageId) messageId = delta.messageId;
    onDelta?.(text, messageId);
  }

  return { text, sessionId, messageId };
}

/**
 * The same turn, shaped as a `TurnOutcome` and with failures folded into the result.
 *
 * The degradation ladder needs a function that reports failure instead of throwing, because its whole
 * job is to try again. Keeping that adaptation here means every caller does not re-implement it.
 */
export async function runTurnOutcome(
  cfg: DeepSeekConfig,
  request: TurnRequest,
  powHeader: string,
): Promise<TurnOutcome> {
  try {
    const r = await runTurn(cfg, request, powHeader);
    return { ok: true, text: r.text, sessionId: r.sessionId, messageId: r.messageId, error: null };
  } catch (e) {
    return {
      ok: false,
      text: '',
      sessionId: null,
      messageId: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

/** Map an upstream exception onto the HTTP status the admin console should report. */
export function statusForUpstreamError(e: unknown): number {
  if (e instanceof NoSessionTokenError) return 503;
  if (e instanceof SessionExpiredError) return 401;
  if (e instanceof UpstreamHintError) return 422;
  if (e instanceof UpstreamError) return 502;
  return 502;
}
