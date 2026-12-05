/**
 * Admin console API client.
 *
 * WHY A SEPARATE MODULE FROM THE COMPONENTS: every request goes through one place, so the session cookie
 * is always sent (`credentials: 'same-origin'`) and the 401 handling is written once. A per-call-site
 * fetch that forgot either would produce the same confusing symptom — an empty table with no error — and
 * that is exactly the bug that broke the workbench's wasm load in an earlier revision.
 *
 * The credential check itself is server-side; nothing here trusts the client.
 */

/** Where to send someone whose session has lapsed. Exported so the shell can use the same rule. */
function loginUrl(): string {
  const next = encodeURIComponent(location.pathname + location.search + location.hash);
  return `/login?next=${next}`;
}

/**
 * A JSON request that carries the session cookie and turns a lapsed session into a navigation.
 *
 * THE 401 BRANCH IS THE POINT. With a session cookie there is no browser prompt to fall back on: once the
 * cookie expires (or the password is rotated, which invalidates every session by design), every API call
 * starts returning 401. Without this, each view would show "HTTP 401" in its own error banner and the
 * console would look broken rather than signed out. Redirecting to the login page is what makes expiry a
 * non-event.
 */
async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { credentials: 'same-origin', ...init });

  if (res.status === 401) {
    location.href = loginUrl();
    // The navigation is in flight; reject so the caller's `finally` blocks run and clear their spinners
    // instead of leaving the view in a loading state until the new page paints.
    throw new Error('登录已过期，正在跳转到登录页…');
  }

  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* a non-JSON body is reported below rather than thrown as a parse error */
  }
  if (!res.ok) {
    throw new Error(errorMessage(json, res.status));
  }
  return json as T;
}

/**
 * Pull a human-readable reason out of an error body.
 *
 * TWO SHAPES ARE CHECKED because the API uses both: OpenAI-style endpoints answer `{error:{message}}`, while the
 * settings handlers answer `{ok:false, detail}`. Reading only the first is what turned a failed connection probe
 * into a bare "HTTP 400" on screen — the diagnostic text was in `detail` and was never looked at. Falling back
 * to the status code keeps that as the last resort rather than the first answer.
 */
function errorMessage(json: unknown, status: number): string {
  if (json && typeof json === 'object') {
    const body = json as { error?: { message?: string }; detail?: string; message?: string };
    const candidate = body.error?.message ?? body.detail ?? body.message;
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return `HTTP ${status}`;
}

/**
 * A POST whose FAILURE IS A RESULT, not a transport error.
 *
 * DELETED WITH THE PROVIDER LAYER. Its only callers were the endpoint probe, the real-completion test and
 * the shape diagnostic, all of which posted to `/admin/api/provider/*` and are gone (ADR-0026). Left in
 * place it would be dead code that still compiles — which is exactly the kind of thing that makes a reader
 * believe a feature exists.
 */

export const api = {
  /** Form-encoded POST, which is what the server's handlers parse. */
  postForm(path: string, fields: Record<string, string>): Promise<unknown> {
    return request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    });
  },
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string) => request<T>(path, { method: 'POST' }),
};

// ─────────────────────────────────────────────────────────────── call records

// The row shapes come from shared/types.ts, which the Worker imports too. See the note there.
export type { CallLogRow, CallLogDetail } from '../../shared/types';
import type { CallLogRow, CallLogDetail } from '../../shared/types';

export interface CallsResponse {
  rows: CallLogRow[];
  total: number;
}

export const listCalls = (params: {
  origin?: string;
  status?: string;
  search?: string;
  offset?: number;
  limit?: number;
}): Promise<CallsResponse> => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  return api.get<CallsResponse>(`/admin/api/calls?${q.toString()}`);
};

export const getCall = (id: number): Promise<CallLogDetail> => api.get<CallLogDetail>(`/admin/api/call?id=${id}`);

// ─────────────────────────────────────────────────────────────────── sessions

export interface SessionRow {
  id: string;
  channel: string;
  pinned: boolean;
  sessionId: string;
  lastMessageId: string | null;
  day: string;
  updatedAt: number;
  current: boolean;
}

export interface SessionsResponse {
  rows: SessionRow[];
  day: string;
  timeZone: string;
  stats: { users: number; today: number };
}

export const listSessions = (): Promise<SessionsResponse> => api.get<SessionsResponse>('/admin/api/sessions');

// ──────────────────────────────────────────────────────────────────── status

export interface StatusResponse {
  sessionToken: { source: string; fingerprint: string | null; length: number };
  pow: { present: boolean; remainingMs: number };
  ed25519: { preferred: string | null; detail: string[] };
  qq: {
    sandbox: boolean;
    apiHost: string;
    appId: string | null;
    /** Where each credential comes from, so the UI can say which one is in effect. Never the secret itself. */
    sources: { appId: 'console' | 'secret' | 'missing'; appSecret: 'console' | 'secret' | 'missing' };
    /** When QQ last called the webhook (epoch ms), or null if it never has. */
    lastWebhookAt: number | null;
    identity: { status: number; body: unknown } | null;
    shareUrl: string | null;
    error: string | null;
  };
  groups: { openid: string; label: string }[];
  interjections: {
    group: string;
    config: { enabled: boolean; perDay: number; mode: string; at?: string; text?: string };
    sent: number;
    nextDueAt: number | null;
    ambient: number;
  }[];
  /** True when `ADMIN_PASSWORD` is set in the Worker environment and overrides the stored hash. */
  adminPasswordOverride: boolean;
}

export const getStatus = (): Promise<StatusResponse> => api.get<StatusResponse>('/admin/api/status');

// ──────────────────────────────────────────────────────────────── completions

/**
 * Ask the console's own endpoint for one turn.
 *
 * THIS USED TO BE A STREAMING `/v1` CLIENT. The workbench called `/v1/chat/completions` with
 * `stream: true` and parsed SSE, because that endpoint existed and it was convenient. Both are gone:
 * `/v1` was an external-caller surface, and the console is not an external caller.
 *
 * The replacement does not stream, and that is a consequence rather than a downgrade. Streaming was a
 * property of the OpenAI wire format; the Worker always accumulated the full answer before returning it
 * anyway (the upstream only offers a stream, and the handler buffered it for the call log). So the SSE
 * frame parsing bought nothing but a second protocol to maintain — and it had a real cost, because a
 * 428 `pow_required` could arrive mid-stream and had to be special-cased before the stream was touched.
 */
export async function chat(body: {
  content: string;
  model?: string;
  sessionKey?: string;
  thinking?: boolean;
  search?: boolean;
}): Promise<ChatResult> {
  const res = await fetch('/admin/api/chat', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  const json = (await res.json().catch(() => null)) as (ChatResult & { error?: { message?: string } }) | null;
  if (!json) throw new Error(`HTTP ${res.status}（响应不是 JSON）`);
  if (!res.ok || !json.ok) {
    throw new Error(json.error?.message ?? json.error ?? `HTTP ${res.status}`);
  }
  return json;
}

export type { ChatResult } from '../../shared/types';

// ────────────────────────────────────────────────────────── history & stats

export interface HistoryTurn {
  id: number;
  createdAt: number;
  status: number;
  latencyMs: number;
  scope: string;
  /** The user's text, extracted from whichever body shape the path produced. */
  user: string;
  reply: string;
  kind: 'chat' | 'task' | 'interjection' | 'command';
  stage: string | null;
  error: string | null;
}

export interface HistoryResponse {
  scopes: { id: string; n: number; newest: number }[];
  turns: HistoryTurn[];
  scope: string;
  limit: number;
}

export const getHistory = (scope: string, limit = 50): Promise<HistoryResponse> => {
  const q = new URLSearchParams();
  if (scope) q.set('scope', scope);
  q.set('limit', String(limit));
  return api.get<HistoryResponse>(`/admin/api/history?${q.toString()}`);
};

export interface StatsResponse {
  days: { day: string; total: number; errors: number; avgLatencyMs: number }[];
  total: number;
  byOrigin: { origin: string; n: number }[];
  byStatus: { status: number; n: number }[];
  latency: { p50: number; p95: number; max: number; avg: number };
  tokens: { prompt: number; completion: number };
  topUsers: { ref: string; n: number }[];
  from: number;
  to: number;
}

export const getStats = (days = 30): Promise<StatsResponse> => api.get<StatsResponse>(`/admin/api/stats?days=${days}`);

// ─────────────────────────────────────────────────────────────────── settings

export type { ModeDefaults, Settings, GroupSettings } from '../../shared/types';
import type { Settings, GroupSettings } from '../../shared/types';

export interface KnownGroup {
  openid: string;
  label: string;
}

export interface SettingsResponse {
  global: Settings;
  groups: GroupSettings[];
  knownGroups: KnownGroup[];
  /** True when `ADMIN_PASSWORD` is set in the Worker environment and overrides the stored hash. */
  adminPasswordOverride: boolean;
}

export const getSettings = (): Promise<SettingsResponse> => api.get<SettingsResponse>('/admin/api/settings');

export const saveGlobalSettings = (fields: Record<string, string>): Promise<{ ok: boolean; detail: string }> =>
  api.postForm('/admin/api/settings/global', fields) as Promise<{ ok: boolean; detail: string }>;

export const saveGroupSettings = (fields: Record<string, string>): Promise<{ ok: boolean; detail: string }> =>
  api.postForm('/admin/api/settings/group', fields) as Promise<{ ok: boolean; detail: string }>;

// ──────────────────────────────────────────────────────────────── access rules

export interface AccessRules {
  users: string[];
  groups: string[];
  deniedUsers: string[];
  deniedGroups: string[];
  mode: 'open' | 'closed';
}

export const getAccess = (): Promise<{ rules: AccessRules; knownGroups: KnownGroup[] }> =>
  api.get('/admin/api/access');

export const saveAccess = (fields: Record<string, string>): Promise<{ ok: boolean; detail: string }> =>
  api.postForm('/admin/api/access', fields) as Promise<{ ok: boolean; detail: string }>;

// ────────────────────────────────────────────────────────────────────── tasks

export type TaskKind = 'daily' | 'weekly' | 'interval';
export type TaskContent = { kind: 'fixed'; text: string } | { kind: 'generated' };

export interface ScheduledTask {
  id: string;
  name: string;
  enabled: boolean;
  group: string;
  kind: TaskKind;
  times: string[];
  weekdays: number[];
  everyMinutes: number;
  content: TaskContent;
  lastRunAt?: number;
}

export interface TasksResponse {
  tasks: ScheduledTask[];
  limits: {
    maxTasks: number;
    maxTimes: number;
    minIntervalMinutes: number;
    maxIntervalMinutes: number;
    nameMax: number;
    textMax: number;
  };
  knownGroups: KnownGroup[];
}

export const getTasks = (): Promise<TasksResponse> => api.get<TasksResponse>('/admin/api/tasks');

export const saveTask = (fields: Record<string, string | string[]>): Promise<{ ok: boolean; detail: string }> => {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    // A repeated key is how the multi-time and multi-weekday fields arrive server-side.
    if (Array.isArray(v)) for (const item of v) body.append(k, item);
    else body.set(k, v);
  }
  return fetch('/admin/api/tasks/save', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  }).then(async (res) => {
    const json = (await res.json()) as { ok: boolean; detail: string };
    return json;
  });
};

export const deleteTask = (id: string): Promise<{ ok: boolean; detail: string }> =>
  api.postForm('/admin/api/tasks/delete', { id }) as Promise<{ ok: boolean; detail: string }>;

export const runTask = (id: string): Promise<{ ok: boolean; detail: string }> =>
  api.postForm('/admin/api/tasks/run', { id }) as Promise<{ ok: boolean; detail: string }>;

export const migrateTasks = (): Promise<{ ok: boolean; detail: string }> =>
  api.post('/admin/api/tasks/migrate') as Promise<{ ok: boolean; detail: string }>;


// ────────────────────────────────────────────────────────────────── utilities

export const fmtTime = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

export const fmtDuration = (ms: number): string => {
  if (ms <= 0) return '已过期';
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
};

/** A status code's tone, for colouring. Kept here so every view agrees. */
export const statusTone = (status: number): 'good' | 'warn' | 'bad' | 'note' =>
  status >= 500 ? 'bad' : status >= 400 ? 'warn' : status >= 300 ? 'note' : 'good';
