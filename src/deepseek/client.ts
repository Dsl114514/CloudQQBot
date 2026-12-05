/**
 * Client for the reverse-engineered DeepSeek web endpoints.
 *
 * Everything here talks to `chat.deepseek.com`'s internal API, never the paid public API.
 *
 * PROTOCOL FACTS (established from the working community clients and from live probing):
 *
 *   1. The chat endpoint is gated by a proof-of-work header. The challenge comes from an
 *      AUTHENTICATED endpoint (an unauthenticated call answers
 *      `{"code":40002,"msg":"Missing Token"}`), and solving it costs more CPU than a
 *      free-plan Worker invocation may spend. So this module never solves anything: it
 *      fetches the challenge and hands it to the caller, who owns the chunked search.
 *
 *   2. `x-hif-leim` — a signature the WEB client sends — is not required, because we do
 *      not present as the web client. The working clients identify as the iOS app
 *      (`x-client-platform: ios`, `x-client-bundle-id: com.deepseek.chat`), and the
 *      server applies simplified validation to app-shaped requests. That is the single
 *      most important detail in this file: impersonating the browser is what would force
 *      us to reproduce a signature we cannot compute in a Worker.
 *
 *   3. Endpoints, in the order a turn uses them:
 *        POST /api/v0/chat/create_pow_challenge   -> { data: { biz_data: { challenge } } }
 *        POST /api/v0/chat_session/create         -> { data: { biz_data: { chat_session } } }
 *        POST /api/v0/chat/completion             -> SSE, gated by x-ds-pow-response
 */

export interface PowChallenge {
  algorithm: string;
  /** 64-hex digest the searched nonce must reproduce exactly. */
  challenge: string;
  salt: string;
  /** Milliseconds-epoch expiry, 300 s after issue. */
  expire_at: number;
  /** Upper bound of the nonce search space, not a work estimate. */
  difficulty: number;
  signature: string;
  target_path: string;
}

export const COMPLETION_PATH = '/api/v0/chat/completion';

export interface DeepSeekConfig {
  baseUrl: string;
  sessionToken: string;
  timeoutMs: number;
}

export class UpstreamError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = 'UpstreamError';
  }
}

/** Upstream reports auth problems as HTTP 200 with a non-zero `code`. */
export class SessionExpiredError extends Error {
  constructor(
    readonly code: number,
    body: string,
  ) {
    super(
      `DeepSeek rejected the session token (code ${code}). It expires after roughly 6 ` +
        `hours and there is no password-free refresh: paste a new userToken in /admin. ` +
        `Upstream said: ${body.slice(0, 200)}`,
    );
    this.name = 'SessionExpiredError';
  }
}

/**
 * Headers for every upstream call.
 *
 * `accept` is overridden per call, because the completion endpoint returns SSE.
 */
function headers(cfg: DeepSeekConfig): Record<string, string> {
  return {
    authorization: `Bearer ${cfg.sessionToken}`,
    'content-type': 'application/json',
    accept: 'application/json',
    // iOS app impersonation. The web client would need `x-hif-leim`, which is derived
    // from browser state and cannot be produced here.
    'user-agent': 'DeepSeek/2.0.4 CFNetwork/1568.100.1 Darwin/24.0.0',
    'x-client-platform': 'ios',
    'x-client-version': '2.0.4',
    'x-client-bundle-id': 'com.deepseek.chat',
    'x-client-locale': 'en_US',
    'x-client-timezone-offset': '28800',
  };
}

async function postJson<T>(cfg: DeepSeekConfig, path: string, body: unknown): Promise<T> {
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    method: 'POST',
    headers: headers(cfg),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(`POST ${path} -> ${res.status}`, res.status, text);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new UpstreamError(`POST ${path} returned non-JSON`, res.status, text);
  }

  const code = (parsed as { code?: number }).code;
  if (typeof code === 'number' && code !== 0) throw new SessionExpiredError(code, text);
  return parsed as T;
}

/**
 * Ask upstream for a proof-of-work challenge.
 *
 * Authenticated but bodyless beyond `target_path`, so it is cheap enough to call per
 * request. The challenge is returned UNSOLVED on purpose — see the module comment.
 */
export async function createPowChallenge(
  cfg: DeepSeekConfig,
  targetPath: string = COMPLETION_PATH,
): Promise<PowChallenge> {
  const res = await postJson<{ data?: { biz_data?: { challenge?: PowChallenge } } }>(
    cfg,
    '/api/v0/chat/create_pow_challenge',
    { target_path: targetPath },
  );
  const challenge = res.data?.biz_data?.challenge;
  if (!challenge?.challenge) {
    throw new UpstreamError('create_pow_challenge returned no challenge', 200, JSON.stringify(res).slice(0, 400));
  }
  return challenge;
}

/** The string every candidate nonce is appended to. Hashed once per challenge. */
export const challengePrefix = (c: Pick<PowChallenge, 'salt' | 'expire_at'>): string =>
  `${c.salt}_${c.expire_at}_`;

/** Create a chat session and return its id. */
export async function createChatSession(cfg: DeepSeekConfig): Promise<string> {
  const res = await postJson<{ data?: { biz_data?: { chat_session?: { id?: string } } } }>(
    cfg,
    '/api/v0/chat_session/create',
    { character_id: 1 },
  );
  const id = res.data?.biz_data?.chat_session?.id;
  if (!id) throw new UpstreamError('chat_session/create returned no id', 200, JSON.stringify(res).slice(0, 400));
  return id;
}

/** Encode a solved challenge into the `x-ds-pow-response` header value. */
export function powResponseHeader(challenge: PowChallenge, answer: number): string {
  const payload = {
    algorithm: challenge.algorithm,
    challenge: challenge.challenge,
    salt: challenge.salt,
    answer,
    signature: challenge.signature,
    target_path: challenge.target_path,
  };
  const json = JSON.stringify(payload);
  // btoa needs a binary string; the JSON is UTF-8 and ids/salts are ASCII in practice,
  // so encode through bytes rather than assuming.
  const bytes = new TextEncoder().encode(json);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// ─────────────────────────────────────────────────────────────── SSE stream decoding

/**
 * A DeepSeek completion stream is server-sent events whose `data:` payloads are
 * JSON-patch-like operations rather than OpenAI chunks. Three shapes carry text:
 *
 *   {"v":{"response":{"fragments":[{"content":"..."}]}}}   opens the turn, carries the id
 *   {"o":"APPEND","v":"..."}                                the incremental case
 *   {"v":"..."}                                             shorthand with no o/p keys
 *
 * A named `hint` event with `type: "error"` carries failures (rate limits, moderation).
 */
export interface StreamDelta {
  text: string;
  messageId: string | null;
}

/** Pull a text fragment out of one decoded event object. */
export function extractFragment(event: Record<string, unknown>): string {
  const o = typeof event.o === 'string' ? event.o : '';
  const v = event.v;

  if (o === 'APPEND' && typeof v === 'string') return v;
  if (v !== undefined && event.p === undefined && event.o === undefined && typeof v === 'string') return v;

  if (v !== null && typeof v === 'object' && 'response' in (v as object)) {
    const fragments = (v as { response?: { fragments?: { content?: string }[] } }).response?.fragments;
    if (Array.isArray(fragments)) return fragments.map((f) => f?.content ?? '').join('');
  }
  return '';
}

const ID_KEYS = ['message_id', 'chat_message_id', 'id', 'response_message_id'] as const;

function asId(value: unknown): string | null {
  if (typeof value === 'string' && value) return value;
  if (typeof value === 'number') return String(value);
  return null;
}

/**
 * Pull the assistant message id out of an event.
 *
 * The id arrives in four different shapes depending on event type, and the API has no
 * published schema, so all four lookups are kept: a top-level id key, a nested id key, a
 * `v.response`-nested id key, and a JSON-pointer `SET` operation.
 */
export function extractMessageId(event: Record<string, unknown>): string | null {
  const o = typeof event.o === 'string' ? event.o : '';
  const p = typeof event.p === 'string' ? event.p : '';
  const v = event.v;

  const tail = p ? p.split('/').pop() ?? '' : '';
  if (o === 'SET' && (ID_KEYS.includes(p as never) || ID_KEYS.includes(tail as never))) {
    const id = asId(v);
    if (id) return id;
  }

  for (const key of ID_KEYS) {
    const id = asId(event[key]);
    if (id) return id;
  }

  if (v !== null && typeof v === 'object') {
    for (const key of ID_KEYS) {
      const id = asId((v as Record<string, unknown>)[key]);
      if (id) return id;
    }
    const inner = (v as { response?: Record<string, unknown> }).response;
    if (inner && typeof inner === 'object') {
      for (const key of ID_KEYS) {
        const id = asId(inner[key]);
        if (id) return id;
      }
    }
  }
  return null;
}

/** Upstream wants parent_message_id as a number when it looks numeric. */
export const coerceMessageId = (value: string | null): string | number | null => {
  if (value === null) return null;
  return /^\d+$/.test(value) ? Number(value) : value;
};

/** A `hint` event with type `error` is fatal for the turn. */
export class UpstreamHintError extends Error {
  constructor(readonly hint: Record<string, unknown>) {
    super(`DeepSeek stream error: ${JSON.stringify(hint).slice(0, 300)}`);
    this.name = 'UpstreamHintError';
  }
}

export interface CompletionRequest {
  chatSessionId: string;
  prompt: string;
  parentMessageId?: string | null;
  powHeader: string;
  thinkingEnabled?: boolean;
  searchEnabled?: boolean;
}

/**
 * POST a turn to the completion endpoint and yield decoded deltas.
 *
 * The caller supplies `powHeader`, which means the caller had to solve the challenge
 * first. Nothing in the Worker can do that within one invocation's CPU budget.
 */
export async function* streamCompletion(
  cfg: DeepSeekConfig,
  req: CompletionRequest,
): AsyncGenerator<StreamDelta> {
  const body = {
    chat_session_id: req.chatSessionId,
    parent_message_id: coerceMessageId(req.parentMessageId ?? null),
    prompt: req.prompt,
    ref_file_ids: [],
    thinking_enabled: req.thinkingEnabled ?? false,
    search_enabled: req.searchEnabled ?? false,
    audio_id: null,
    preempt: false,
    model_type: null,
  };

  const res = await fetch(`${cfg.baseUrl}${COMPLETION_PATH}`, {
    method: 'POST',
    headers: { ...headers(cfg), accept: 'text/event-stream', 'x-ds-pow-response': req.powHeader },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new UpstreamError(`POST ${COMPLETION_PATH} -> ${res.status}`, res.status, text);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let currentEvent = 'message';
  let messageId: string | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE frames are separated by a blank line; keep the trailing partial frame.
    let sep: number;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);

      for (const rawLine of frame.split('\n')) {
        const line = rawLine.trim();
        if (!line) continue;

        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
          continue;
        }
        if (!line.startsWith('data:')) continue;

        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') {
          currentEvent = 'message';
          continue;
        }

        let event: Record<string, unknown>;
        try {
          event = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          currentEvent = 'message';
          continue;
        }

        if (currentEvent === 'hint' && event.type === 'error') throw new UpstreamHintError(event);
        currentEvent = 'message';

        if (messageId === null) messageId = extractMessageId(event);

        const text = extractFragment(event);
        if (text) yield { text, messageId };
      }
    }
  }
}
