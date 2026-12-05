/**
 * Call-log storage in D1.
 *
 * Every call writes one row, request and response bodies included — the audit view
 * exists to answer "what did it actually ask and answer", so trimming bodies would
 * remove the feature. That fixes the throughput ceiling at D1's free-tier write quota
 * (100,000 rows/day).
 *
 * `origin` is not decoration: QQ-sourced rows carry user conversations, and the QQ
 * platform's operating rules require deleting user data when a service is terminated,
 * so retention has to be expressible per origin.
 */

import type { CallLogRow, Env } from '../types';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS call_log (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at        INTEGER NOT NULL,
  origin            TEXT    NOT NULL,
  origin_ref        TEXT,
  model             TEXT    NOT NULL,
  prompt_tokens     INTEGER,
  completion_tokens INTEGER,
  latency_ms        INTEGER NOT NULL,
  status            INTEGER NOT NULL,
  error             TEXT,
  request_body      TEXT    NOT NULL,
  response_body     TEXT
);
CREATE INDEX IF NOT EXISTS idx_call_log_created ON call_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_call_log_origin  ON call_log (origin, created_at DESC);

-- The captured DeepSeek userToken lives here rather than only in a Worker secret, so it
-- can be rotated from /admin without a redeploy. Roughly every 6 hours a human has to
-- paste a new one.
CREATE TABLE IF NOT EXISTS app_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/**
 * Idempotently create the schema. Safe to call on every cold start.
 *
 * The statements are split on `;` because D1 wants one statement per prepared query. That
 * splitting is only safe once `--` comments are removed first: SCHEMA contains documentation
 * comments, and a semicolon INSIDE a comment (there is one, in the note about rotating the
 * token) splits the comment in half and leaves a fragment that starts with prose instead of
 * SQL. D1 then rejects the whole batch, which is a 500 on every route — /health included.
 *
 * Comments are stripped here rather than removed from SCHEMA so the documentation stays
 * where a reader looks for it.
 */
export function schemaStatements(schema: string = SCHEMA): string[] {
  return schema
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export async function ensureSchema(db: D1Database): Promise<void> {
  await db.batch(schemaStatements().map((s) => db.prepare(s)));
}

export interface LogInput {
  origin: CallLogRow['origin'];
  originRef?: string | null;
  model: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  latencyMs: number;
  status: number;
  error?: string | null;
  requestBody: unknown;
  responseBody: unknown;
}

/**
 * Append one call-log row.
 *
 * Never throws: a logging failure must not turn a successful completion into an error
 * response for the caller. Failures are reported to the console instead.
 */
export async function writeCallLog(db: D1Database, entry: LogInput): Promise<number | null> {
  try {
    const res = await db
      .prepare(
        `INSERT INTO call_log
           (created_at, origin, origin_ref, model, prompt_tokens, completion_tokens,
            latency_ms, status, error, request_body, response_body)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      )
      .bind(
        Date.now(),
        entry.origin,
        entry.originRef ?? null,
        entry.model,
        entry.promptTokens ?? null,
        entry.completionTokens ?? null,
        Math.round(entry.latencyMs),
        entry.status,
        entry.error ?? null,
        safeStringify(entry.requestBody),
        entry.responseBody === null || entry.responseBody === undefined
          ? null
          : safeStringify(entry.responseBody),
      )
      .run();
    return res.meta.last_row_id ?? null;
  } catch (e) {
    console.error('writeCallLog failed', e);
    return null;
  }
}

/** Bodies can contain arbitrary values, including cycles from an upstream echo. */
function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return JSON.stringify({ note: 'unserialisable value', type: typeof value });
  }
}

export interface LogQuery {
  origin?: string;
  status?: number;
  search?: string;
  limit?: number;
  offset?: number;
}

export async function listCallLogs(
  db: D1Database,
  q: LogQuery,
): Promise<{ rows: Omit<CallLogRow, 'request_body' | 'response_body'>[]; total: number }> {
  const where: string[] = [];
  const binds: unknown[] = [];

  if (q.origin) {
    where.push('origin = ?');
    binds.push(q.origin);
  }
  if (typeof q.status === 'number') {
    where.push('status = ?');
    binds.push(q.status);
  }
  if (q.search) {
    // Body search is the point of the audit view: "which call said X".
    where.push('(request_body LIKE ? OR response_body LIKE ?)');
    binds.push(`%${q.search}%`, `%${q.search}%`);
  }

  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const offset = Math.max(q.offset ?? 0, 0);

  const totalRow = await db.prepare(`SELECT COUNT(*) AS n FROM call_log ${clause}`).bind(...binds).first<{ n: number }>();
  const rows = await db
    .prepare(
      `SELECT id, created_at, origin, origin_ref, model, prompt_tokens, completion_tokens,
              latency_ms, status, error
         FROM call_log ${clause}
        ORDER BY id DESC
        LIMIT ? OFFSET ?`,
    )
    .bind(...binds, limit, offset)
    .all();

  return { rows: (rows.results ?? []) as never, total: totalRow?.n ?? 0 };
}

export async function getCallLog(db: D1Database, id: number): Promise<CallLogRow | null> {
  return await db.prepare('SELECT * FROM call_log WHERE id = ?').bind(id).first<CallLogRow>();
}

/** Delete rows older than `beforeMs`, optionally restricted to one origin. */
export async function purgeCallLogs(db: D1Database, beforeMs: number, origin?: string): Promise<number> {
  const res = origin
    ? await db.prepare('DELETE FROM call_log WHERE created_at < ? AND origin = ?').bind(beforeMs, origin).run()
    : await db.prepare('DELETE FROM call_log WHERE created_at < ?').bind(beforeMs).run();
  return res.meta.changes ?? 0;
}

// ───────────────────────────────────────────────────────────────────── app_state

export async function getState(db: D1Database, key: string): Promise<string | null> {
  const row = await db.prepare('SELECT value FROM app_state WHERE key = ?').bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

export async function setState(db: D1Database, key: string, value: string): Promise<void> {
  await db
    .prepare('INSERT INTO app_state (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2')
    .bind(key, value)
    .run();
}

/**
 * The live DeepSeek session token.
 *
 * Resolution order is row-then-secret so that rotating from /admin works immediately,
 * while a fresh deployment with only `wrangler secret put` also works.
 */
export const SESSION_TOKEN_KEY = 'deepseek_session_token';

export async function resolveSessionToken(env: Env): Promise<string> {
  return (await getState(env.DB, SESSION_TOKEN_KEY)) || env.DEEPSEEK_SESSION_TOKEN || '';
}

// ──────────────────────────────────────────────────────────────── QQ credentials

/**
 * QQ bot credentials, resolvable from D1 as well as from Worker secrets.
 *
 * WHY THIS EXISTS. `QQ_APP_ID` and `QQ_APP_SECRET` could only be set with `wrangler secret put`, which means
 * provisioning a bot required a terminal — even though the console is the place an operator configures
 * everything else. Setting them there is strictly better for the case that actually happens: a new bot app
 * is created in the QQ portal, and its two values need to go somewhere immediately.
 *
 * ORDER IS ROW-THEN-SECRET, matching the session token. That is what makes both work at once:
 *
 *   - a deployment that sets them from the console starts working immediately, no redeploy;
 *   - a deployment that already used `wrangler secret put` keeps working untouched;
 *   - and clearing the row falls back to the secret rather than breaking the bot.
 *
 * SECURITY NOTE, stated plainly because it is a real difference: a Worker secret is not readable by the
 * Worker at all — only bound into it. A row in D1 IS readable by anything that can read the database, and
 * `AppSecret` signs the webhook callbacks, so leaking it lets someone forge QQ events. The mitigations are
 * that the row is only writable through the authenticated admin API, it is never returned to the browser
 * (only a masked preview), and the export path does not include `app_state`.
 */
export const QQ_APP_ID_KEY = 'qq_app_id';
export const QQ_APP_SECRET_KEY = 'qq_app_secret';

/** The AppID, preferring the console value over the secret. */
export async function resolveQqAppId(env: Env): Promise<string> {
  return (await getState(env.DB, QQ_APP_ID_KEY)) || env.QQ_APP_ID || '';
}

/** The AppSecret, preferring the console value over the secret. */
export async function resolveQqAppSecret(env: Env): Promise<string> {
  return (await getState(env.DB, QQ_APP_SECRET_KEY)) || env.QQ_APP_SECRET || '';
}

/** Where a credential came from, so the console can say which one is in effect. */
export type CredentialSource = 'console' | 'secret' | 'missing';

export async function qqCredentialSources(env: Env): Promise<{ appId: CredentialSource; appSecret: CredentialSource }> {
  const [id, secret] = await Promise.all([
    getState(env.DB, QQ_APP_ID_KEY),
    getState(env.DB, QQ_APP_SECRET_KEY),
  ]);
  return {
    appId: id ? 'console' : env.QQ_APP_ID ? 'secret' : 'missing',
    appSecret: secret ? 'console' : env.QQ_APP_SECRET ? 'secret' : 'missing',
  };
}
