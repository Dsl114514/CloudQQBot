/**
 * Admin mutations, as JSON.
 *
 * These used to return a rendered HTML page — the form POST re-rendered the whole view with a success
 * banner. That is replaced by the Vue console calling these endpoints and updating itself, so the
 * responses are now small JSON objects.
 *
 * The distinction that matters: these are the WRITE paths, and each one validates server-side. The
 * client is a view, never a security boundary, and every rule enforced here (a group id that must have
 * been seen, a token that must parse, a non-negative day count) is enforced because the server refuses
 * — not because the form prevents it.
 */

import type { Env } from '../types';
import { setState, getState, writeCallLog, SESSION_TOKEN_KEY, QQ_APP_ID_KEY, QQ_APP_SECRET_KEY, qqCredentialSources } from '../db/store';
import { clearSession, purgeSessions, setSessionPinned, purgeLegacySessions, WORKBENCH_SESSION_KEY } from '../qq/session';
import { normalizeConfig, setInterjectionConfig, clearInterjectionConfig, runInterjectionNow } from '../qq/interject';
import { sendQQMessage } from '../qq/webhook';
import { createPowChallenge } from '../deepseek/client';
import { knownGroups } from './groups';
import { ADMIN_PASSWORD_KEY, verifyPassword, setAdminPassword, sessionCookie, adminPasswordOverride } from './auth';

/** A JSON result. `ok: false` carries the reason the client shows. */
const result = (ok: boolean, detail: string) => Response.json({ ok, detail }, { status: ok ? 200 : 400 });

/**
 * Change the admin password from the console.
 *
 * WHY THE CURRENT PASSWORD IS REQUIRED. The caller already holds a valid session, so this is not
 * authentication — it is a guard against the two ways this goes wrong without it: a session left open on a
 * shared machine being used to lock the owner out, and a mistyped new password being unrecoverable (there is
 * no reset link; recovery means `wrangler d1 execute`).
 *
 * SESSIONS ARE RE-ISSUED ON SUCCESS, AND THAT IS DELIBERATE. Sessions are HMAC cookies keyed on the stored
 * password hash, so changing the password invalidates every session — including the one making this request.
 * Without re-issuing, "change password" would immediately bounce the operator to the login page with no
 * explanation, which reads as a failure. Re-issuing keeps THIS caller signed in while every other device is
 * signed out, which is the behaviour you want after a password change.
 */
export async function handlePasswordChange(env: Env, form: FormData, url: URL): Promise<Response> {
  const current = String(form.get('current') ?? '');
  const next = String(form.get('next') ?? '');
  const confirm = String(form.get('confirm') ?? '');

  /**
   * REFUSE WHEN THE OVERRIDE IS IN EFFECT, instead of silently writing a hash nobody will ever use.
   *
   * `ADMIN_PASSWORD` wins over the D1 row unconditionally, so a successful write here would report "password
   * updated" and then keep accepting only the environment variable — the worst possible outcome for a
   * password change, because it reports success and does nothing.
   */
  if (adminPasswordOverride(env)) {
    return result(
      false,
      '这个部署设置了 ADMIN_PASSWORD 环境变量，它会覆盖这里保存的密码。' +
        '要改密码，请到 Cloudflare 控制台修改或删除那个变量（删除后会回退到 D1 里保存的密码）。',
    );
  }

  const record = await getState(env.DB, ADMIN_PASSWORD_KEY);
  if (!record) return result(false, '还没有设置过管理员密码，请用 /setup 初始化。');

  if (!(await verifyPassword(current, record))) {
    return result(false, '当前密码不正确。');
  }

  /**
   * Twelve characters, matching the wizard. Length is the only rule enforced: composition rules
   * (upper/lower/digit/symbol) measurably push people toward predictable substitutions, and a long
   * passphrase beats a short "complex" one.
   */
  if (next.length < 12) return result(false, '新密码至少 12 位。');
  if (next !== confirm) return result(false, '两次输入的新密码不一致。');
  if (next === current) return result(false, '新密码和当前密码相同，没有改动。');

  await setAdminPassword(env, next);

  const cookie = await sessionCookie(env, url);
  return Response.json(
    { ok: true, detail: '密码已更新。其他设备上的登录已失效，当前这台保持登录。' },
    { headers: { 'set-cookie': cookie } },
  );
}

/**
 * Extract the token from whatever the browser's localStorage actually held.
 *
 * MEASURED against the real site: `localStorage.getItem('userToken')` returns a JSON envelope, not a
 * bare token:
 *
 *   {"value":"CBq1z5sz…","__version":"0"}
 *
 * so pasting the obvious thing (what the DevTools row shows) previously stored a shape upstream would
 * never accept, and — worse — the form reported success. Both forms are now accepted, and a value that
 * is neither is rejected instead of being written.
 */
export function parseSessionToken(raw: string): { token: string } | { error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: '令牌为空' };

  let candidate = trimmed;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { value?: unknown };
      if (typeof parsed.value !== 'string' || !parsed.value.trim()) {
        return { error: '这是 JSON，但里面没有 `value` 字段。请粘贴 localStorage 里 userToken 的 value。' };
      }
      candidate = parsed.value.trim();
    } catch {
      return { error: '看起来是 JSON 但解析失败。请粘贴 userToken 的 value 字段本身。' };
    }
  }

  candidate = candidate.replace(/^Bearer\s+/i, '').trim();

  if (candidate.length < 16) {
    return { error: `令牌长度只有 ${candidate.length}，太短，几乎肯定不是真的 userToken。` };
  }
  if (candidate.startsWith('{') || /\s/.test(candidate)) {
    return { error: '令牌里出现空白或 JSON 括号，请确认复制的是 value 字段本身。' };
  }
  return { token: candidate };
}

/** A short, non-reversible label so a token can be recognised without being displayed. */
export function fingerprint(token: string): string {
  return `${token.slice(0, 6)}…${token.slice(-4)}`;
}

/**
 * Save a rotated session token, and VERIFY it against upstream before reporting success.
 *
 * Shape checking cannot tell a real token from a typed-looking string — a 38-character nonsense value
 * passes every cheap test. The only real check is asking upstream, so that happens immediately and the
 * answer is reported. Otherwise a bad paste is stored silently and every later call fails for a reason
 * that looks unrelated to what was just done.
 */
export async function handleTokenUpdate(env: Env, form: FormData): Promise<Response> {
  const parsed = parseSessionToken(String(form.get('token') ?? ''));
  if ('error' in parsed) return result(false, parsed.error);

  await setState(env.DB, SESSION_TOKEN_KEY, parsed.token);

  const fp = fingerprint(parsed.token);
  try {
    await createPowChallenge({
      baseUrl: env.DEEPSEEK_API_BASE || 'https://chat.deepseek.com',
      sessionToken: parsed.token,
      timeoutMs: Number(env.UPSTREAM_TIMEOUT_MS || 30000),
    });
    return result(true, `已保存并验证通过（长度 ${parsed.token.length}，指纹 ${fp}）—— 上游接受了这个令牌。`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return result(
      false,
      `已保存（长度 ${parsed.token.length}，指纹 ${fp}），但上游拒绝了它：${msg}。` +
        `如果提示 Missing Token 或 40002，说明粘贴的值不是有效的 userToken。`,
    );
  }
}

export async function handlePurge(env: Env, form: FormData): Promise<Response> {
  const days = Number(form.get('days') ?? 30);
  const origin = String(form.get('origin') ?? '') || undefined;
  if (!Number.isFinite(days) || days < 0) return result(false, '天数必须是非负数。');
  const deleted = await purgeCallLogsSafe(env, days, origin);
  return result(true, `已删除 ${deleted} 条记录${origin ? `（来源 ${origin}）` : ''}。`);
}

/** Kept separate so the import list stays readable. */
async function purgeCallLogsSafe(env: Env, days: number, origin?: string): Promise<number> {
  const { purgeCallLogs } = await import('../db/store');
  return purgeCallLogs(env.DB, Date.now() - days * 86_400_000, origin);
}

/** Delete conversation sessions inactive for N days. Separate data, separate retention. */
/**
 * Save the QQ bot credentials from the console.
 *
 * WHY THIS EXISTS. These two values could only be set with `wrangler secret put`, so provisioning a bot
 * required a terminal even though the console configures everything else. The case that actually happens is
 * "I just created a bot app in the QQ portal and need to put its two values somewhere now" — that belongs in
 * the UI.
 *
 * BLANK MEANS UNCHANGED, matching the rule the (now removed) provider endpoint keys used: the AppSecret is
 * never sent back to the browser, so the form cannot prefill it, and an empty field must therefore not erase
 * the stored value. `clear` is a separate explicit action.
 *
 * APPID IS VALIDATED AS DIGITS. It is a numeric id in the QQ portal, and a paste carrying surrounding text or
 * a stray space is a realistic mistake whose symptom (every API call returns 100016) never mentions the id.
 */
export async function handleQqCredentials(env: Env, form: FormData): Promise<Response> {
  const appId = String(form.get('appId') ?? '').trim();
  const appSecret = String(form.get('appSecret') ?? '').trim();

  if (String(form.get('clear') ?? '') === 'on') {
    /**
     * DELETE rather than store an empty string. The resolvers fall back to the Worker secret on a MISSING
     * row, so an empty row would shadow a working `wrangler secret put` value with ''.
     */
    await env.DB.prepare('DELETE FROM app_state WHERE key IN (?, ?)').bind(QQ_APP_ID_KEY, QQ_APP_SECRET_KEY).run();
    const after = await qqCredentialSources(env);
    return result(
      true,
      `已清除控制台里保存的 QQ 凭据。现在生效的来源：AppID=${after.appId}，AppSecret=${after.appSecret}。`,
    );
  }

  if (!appId && !appSecret) return result(false, 'AppID 和 AppSecret 都为空，没有改动。');

  if (appId) {
    if (!/^\d+$/.test(appId)) {
      return result(false, 'AppID 应该全是数字。从 QQ 开放平台复制时容易带上多余的空格或文字。');
    }
    await setState(env.DB, QQ_APP_ID_KEY, appId);
  }
  if (appSecret) {
    if (appSecret.length < 16) return result(false, 'AppSecret 看起来太短 —— 它是一长串字符，不是密码。');
    await setState(env.DB, QQ_APP_SECRET_KEY, appSecret);
  }

  const sources = await qqCredentialSources(env);
  const saved = [appId && 'AppID', appSecret && 'AppSecret'].filter(Boolean).join(' 和 ');
  return result(
    true,
    `已保存 ${saved}。现在生效的来源：AppID=${sources.appId}，AppSecret=${sources.appSecret}。` +
      ' 回调验签会立刻用新值 —— 如果它与 QQ 控制台里的 AppSecret 不一致，回调会开始返回 401。',
  );
}

export async function handleSessionPurge(env: Env, form: FormData): Promise<Response> {
  const days = Number(form.get('days') ?? 7);
  if (!Number.isFinite(days) || days < 0) return result(false, '天数必须是非负数。');
  const removed = await purgeSessions(env, days === 0 ? undefined : Date.now() - days * 86_400_000);
  return result(true, days === 0 ? `已删除全部 ${removed} 个会话。` : `已删除 ${removed} 个超过 ${days} 天未活动的会话。`);
}

/**
 * Start a new conversation for one user.
 *
 * The operator's version of the user-facing `/reset`: the people who read this page are the ones asked
 * "the bot is confused, can you fix it", and telling them to type a command is a worse answer.
 */
export async function handleSessionReset(env: Env, form: FormData): Promise<Response> {
  const id = String(form.get('id') ?? '').trim();
  if (!id) return result(false, '缺少会话标识。');
  await clearSession(env, id);
  return result(true, `已为 ${id} 开新会话 —— 它的下一条消息会从空白上下文开始。`);
}

/**
 * Keep a conversation indefinitely, or let it reset daily again.
 *
 * The daily reset is right for most chat and wrong for a thread someone is deliberately building on,
 * so it is opt-out per session rather than a global setting.
 */
export async function handleSessionPin(env: Env, form: FormData): Promise<Response> {
  const id = String(form.get('id') ?? '').trim();
  const pinned = String(form.get('pinned') ?? '') === 'true';
  if (!id) return result(false, '缺少会话标识。');
  const r = await setSessionPinned(env, id, pinned);
  return result(r.ok, r.detail);
}

/** Clear the workbench's own thread. */
export async function handleWorkbenchReset(env: Env): Promise<Response> {
  await clearSession(env, WORKBENCH_SESSION_KEY);
  return result(true, '工作台会话已重置 —— 下一条消息会开一个新会话。');
}

/** Remove session rows stored in the pre-channel format. */
export async function handleLegacyPurge(env: Env): Promise<Response> {
  const removed = await purgeLegacySessions(env);
  return result(
    true,
    removed.length
      ? `已删除 ${removed.length} 个旧格式会话：${removed.slice(0, 5).join('、')}${removed.length > 5 ? ' 等' : ''}。`
      : '没有旧格式会话需要清理。',
  );
}

/**
 * Configure the scheduled interjection for one group.
 *
 * REFUSES A GROUP ID THAT HAS NEVER BEEN SEEN. This is the check that was missing: a config saved
 * against an id no event will ever carry never fires and produces no error anywhere — the failure mode
 * is indistinguishable from "the feature does not work", which is exactly how it presented. See
 * ADR-0015.
 */
export async function handleInterjectionConfig(env: Env, form: FormData): Promise<Response> {
  const group = String(form.get('group') ?? '').trim();
  if (!group) return result(false, '缺少群标识。');

  const seen = await knownGroups(env);
  if (!seen.some((g) => g.openid === group)) {
    const looksLikeSessionKey = group.includes(':');
    return result(
      false,
      `这个群标识从未出现在任何事件里，保存了也不会触发：${group.slice(0, 40)}` +
        (looksLikeSessionKey
          ? '。它看起来像内部会话标识（形如 group:群:成员），请从下拉里选择真正的群。'
          : '。请先在群里 @ 一次机器人，让它出现在下拉列表里。'),
    );
  }

  const config = normalizeConfig({
    enabled: form.get('enabled') === 'on' || form.get('enabled') === 'true',
    perDay: Number(form.get('perDay') ?? 1),
    mode: String(form.get('mode') ?? 'random') as 'random' | 'fixed',
    at: String(form.get('at') ?? ''),
    text: String(form.get('text') ?? ''),
  });
  await setInterjectionConfig(env, group, config);

  const summary = config.enabled
    ? `已保存：每天 ${config.perDay} 次，` +
      `${config.mode === 'fixed' ? `固定 ${config.at ?? '（时间无效，已忽略）'}` : '随机时间'}` +
      (config.text ? `，发送固定内容「${config.text.slice(0, 20)}」` : '，内容由模型根据群聊生成')
    : '已保存：发牢骚功能已关闭。';
  return result(true, summary);
}

/**
 * Send an interjection immediately, ignoring the schedule.
 *
 * The schedule is deliberately unpredictable, so waiting to see whether it works is not a reasonable
 * way to test it — "it never fired" and "it fired and failed" look identical from outside.
 */
export async function handleInterjectionTest(env: Env, form: FormData): Promise<Response> {
  const group = String(form.get('group') ?? '').trim();
  if (!group) return result(false, '缺少群标识。');
  const started = Date.now();
  const r = await runInterjectionNow(env, group, (text) =>
    sendQQMessage(env, { path: `/v2/groups/${group}/messages`, msgSeq: 90 }, text, { passive: false }),
  );
  // Logged like a scheduled one, so a manual test is visible in the same place as the real thing.
  await writeCallLog(env.DB, {
    origin: 'qq',
    originRef: group,
    model: 'deepseek-web',
    latencyMs: Date.now() - started,
    status: r.ok ? 200 : 502,
    error: r.ok ? null : r.detail.slice(0, 200),
    requestBody: { interjection: true, manual: true, group },
    responseBody: { detail: r.detail },
  });
  return result(r.ok, r.detail);
}

/** Remove a group's interjection configuration and its bookkeeping. */
export async function handleInterjectionClear(env: Env, form: FormData): Promise<Response> {
  const group = String(form.get('group') ?? '').trim();
  if (!group) return result(false, '缺少群标识。');
  await clearInterjectionConfig(env, group);
  return result(true, `已清除 ${group} 的发牢骚配置。`);
}
