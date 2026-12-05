/**
 * Admin authentication, and the first-run wizard that bootstraps it.
 *
 * WHY THE PASSWORD IS NOT A WORKER SECRET.
 *
 * It used to be `ADMIN_PASSWORD`. A secret is either present or absent, and those are the only two
 * states a Worker can observe — an unset secret and one set to the empty string are indistinguishable
 * from inside. That makes "has anyone configured this deployment yet?" unanswerable, and without that
 * answer there is no safe way to show a setup screen: every visit would have to be treated as either
 * already-configured (so the screen is useless) or not (so it is a permanent bypass).
 *
 * Storing a HASH in D1 turns the question into a row that either exists or does not. The trade is real
 * and it is the reason this file is careful:
 *
 *   - a hash in D1 is only as safe as the D1 binding, whereas a secret never leaves the Worker's
 *     environment configuration;
 *   - and losing the password now means reaching for `wrangler d1 execute` instead of
 *     `wrangler secret put`. That recovery path is documented in the README, because a lockout with no
 *     documented exit is worse than the bypass it prevents.
 *
 * WHAT IS STORED: `pbkdf2$<iterations>$<salt-b64>$<hash-b64>`. PBKDF2-HMAC-SHA-256 via WebCrypto,
 * because it is the only password KDF available in the Workers runtime — there is no scrypt or argon2,
 * and shipping a wasm implementation to hash one password would cost more CPU than the 10 ms budget
 * allows on a cold isolate.
 */

import type { Env } from '../types';
import { getState, setState } from '../db/store';

/** The `app_state` key holding the password record. */
export const ADMIN_PASSWORD_KEY = 'admin_password';

/**
 * PBKDF2 rounds.
 *
 * CHOSEN FOR THE RUNTIME, NOT FOR A SPEC SHEET. The free plan gives ~10 ms of CPU per invocation, and a
 * password check happens on every console request. 100,000 rounds is the usual modern floor and costs
 * more than this budget on a cold isolate; 50,000 is what fits while still being far above the point
 * where a stolen hash is cheap to attack with a dictionary. The number is stored IN the record, so it
 * can be raised later without invalidating existing passwords.
 */
const ITERATIONS = 50_000;

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Derive the raw PBKDF2 output. */
async function derive(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as unknown as BufferSource, iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return new Uint8Array(bits);
}

/** Build the stored record for a new password. */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt, ITERATIONS);
  return `pbkdf2$${ITERATIONS}$${toBase64(salt)}$${toBase64(hash)}`;
}

/**
 * Compare a password against a stored record, in constant time over the derived bytes.
 *
 * The comparison walks the full length regardless of where the first difference is, for the same reason
 * the old plaintext check did: a timing signal on a password check is a password oracle.
 */
export async function verifyPassword(password: string, record: string): Promise<boolean> {
  const parts = record.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1) return false;

  let salt: Uint8Array;
  let expected: Uint8Array;
  try {
    salt = fromBase64(parts[2]);
    expected = fromBase64(parts[3]);
  } catch {
    return false;
  }

  const actual = await derive(password, salt, iterations);
  const len = Math.max(actual.length, expected.length);
  let diff = actual.length ^ expected.length;
  for (let i = 0; i < len; i++) diff |= (actual[i] | 0) ^ (expected[i] | 0);
  return diff === 0;
}

/** Whether an admin password has been set. The one question the whole wizard hinges on. */
export async function hasAdminPassword(env: Env): Promise<boolean> {
  /**
   * A CONFIGURED `ADMIN_PASSWORD` ENV VAR COUNTS AS "SET", and this is load-bearing.
   *
   * The override exists to rescue a deployment whose password is lost: set the variable in the Cloudflare
   * dashboard and you are back in. But if the wizard still considered the deployment unclaimed, it would
   * stay open and the first visitor could take it over — so the override must also close the wizard.
   */
  if (adminPasswordOverride(env)) return true;
  const record = await getState(env.DB, ADMIN_PASSWORD_KEY);
  return Boolean(record && record.includes('$'));
}

/**
 * The `ADMIN_PASSWORD` environment variable, if configured.
 *
 * THE RECOVERY PATH THAT DOES NOT NEED A TERMINAL. Forgetting the password previously meant
 * `wrangler d1 execute` to delete a row — fine if you have the CLI and the account token to hand, useless if
 * you only have a browser. Setting a variable in the Cloudflare dashboard is the same action as editing any
 * other binding, and it works from anywhere.
 *
 * IT WINS OVER THE STORED HASH, unconditionally. That is the point of an override: a lost password is
 * precisely the case where the stored value must be ignored. Two consequences, both intended:
 *
 *   - the wizard stays closed while the variable is set (see `hasAdminPassword`), so the deployment cannot be
 *     claimed by a stranger in the meantime;
 *   - removing the variable restores whatever hash is in D1, so the override is reversible without data loss.
 *
 * The minimum length is not enforced here. A short value is a bad idea, but refusing to start on a
 * rescue path is worse than accepting a weak one — the operator is already in trouble.
 */
export function adminPasswordOverride(env: Env): string | null {
  const value = env.ADMIN_PASSWORD;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Write the password record. Used by the wizard and by the rotation script. */
export async function setAdminPassword(env: Env, password: string): Promise<void> {
  await setState(env.DB, ADMIN_PASSWORD_KEY, await hashPassword(password));
}

/**
 * Constant-time string compare that does not leak length via early exit.
 *
 * WebCrypto's timingSafeEqual is not exposed in Workers, so it is written out.
 *
 * Exported because the `ADMIN_PASSWORD` override is compared against a plain environment string rather than
 * a PBKDF2 record, and that comparison needs the same property: a byte-by-byte early exit would leak the
 * override one character at a time to anyone timing the login endpoint.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  }
  return diff === 0;
}

/** Decode the `user:password` pair out of an `Authorization: Basic` header. */
function basicCredentials(authorization: string | null): { user: string; password: string } | null {
  if (!authorization || !authorization.toLowerCase().startsWith('basic ')) return null;
  let decoded: string;
  try {
    decoded = atob(authorization.slice(6).trim());
  } catch {
    return null;
  }
  const idx = decoded.indexOf(':');
  if (idx < 0) return null;
  return { user: decoded.slice(0, idx), password: decoded.slice(idx + 1) };
}

/**
 * Check the Basic credentials against the stored hash, or against the `ADMIN_PASSWORD` override.
 *
 * Fails CLOSED in every direction: no stored password means no access (the wizard is the only way in),
 * and an unparseable header is a failure rather than an anonymous pass.
 */
export async function checkAdminAuth(env: Env, authorization: string | null): Promise<boolean> {
  const creds = basicCredentials(authorization);
  if (!creds) return false;

  const override = adminPasswordOverride(env);
  if (override) return timingSafeEqualStr(creds.password, override);

  const record = await getState(env.DB, ADMIN_PASSWORD_KEY);
  if (!record) return false;
  return verifyPassword(creds.password, record);
}

/** A 401 that asks the browser for credentials. */
export function basicAuthChallenge(): Response {
  return new Response('authentication required', {
    status: 401,
    headers: { 'www-authenticate': 'Basic realm="CloudQQBot admin", charset="UTF-8"' },
  });
}

// ────────────────────────────────────────────────────────────────────── sessions

/**
 * Session cookies, so the console has a LOGIN PAGE rather than a browser password prompt.
 *
 * WHY NOT KEEP BASIC AUTH AS THE ONLY MECHANISM. It works, and it is one header — but the prompt is the
 * browser's, not ours: it cannot be styled, it cannot say "the password is wrong" (it re-prompts forever,
 * which reads as a broken page), it cannot offer a "sign out" button that actually clears the credential,
 * and on mobile it appears as a modal with no context. For a console an operator opens daily, that is a
 * worse experience than a form for no security gain.
 *
 * WHY THE COOKIE IS SIGNED WITH THE PASSWORD HASH AS THE KEY. This is the load-bearing decision:
 *
 *   - There is no new secret to configure, so a deployment cannot be broken by forgetting one.
 *   - Rotating the password CHANGES the key, which invalidates every outstanding session automatically.
 *     That is the behaviour you want and would otherwise have to build: `rotate-admin-password.mjs` now
 *     signs everyone out by doing its job.
 *   - There is no session table, so verification costs no D1 write and a stateless isolate can check it.
 *
 * The value carries its own expiry and is compared in constant time, so a cookie cannot be extended by
 * editing it, and a partial match reveals nothing about the key.
 */
const SESSION_COOKIE = 'cqq_session';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

const encoderForHmac = new TextEncoder();

/**
 * The secret material sessions are signed with.
 *
 * ONE FUNCTION, BECAUSE THE OVERRIDE MUST PROPAGATE EVERYWHERE. Sessions are HMAC cookies keyed on the
 * password record, and that is what makes rotating the password sign everyone out. If the `ADMIN_PASSWORD`
 * override changed the accepted password but NOT the signing key, then setting the variable would leave every
 * existing session valid — an override that does not actually take effect for anyone already signed in.
 *
 * So both the writer and the verifier read the key from here, and the override is the key material when it is
 * present. Setting it therefore invalidates every outstanding session, which is the correct behaviour for a
 * rescue: you do not know who else is holding a cookie.
 */
async function sessionKeyMaterial(env: Env): Promise<string | null> {
  const override = adminPasswordOverride(env);
  if (override) return `override:${override}`;
  return getState(env.DB, ADMIN_PASSWORD_KEY);
}

/** Import the key material as an HMAC key. */
async function sessionKey(material: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoderForHmac.encode(`cloudqqbot-session:${material}`), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `v1.<expiresAtMs>.<hmacHex>` */
async function signSession(record: string, expiresAt: number): Promise<string> {
  const key = await sessionKey(record);
  const mac = await crypto.subtle.sign('HMAC', key, encoderForHmac.encode(`v1.${expiresAt}`));
  return `v1.${expiresAt}.${toHex(mac)}`;
}

/**
 * Build the `Set-Cookie` value.
 *
 * `Secure` is set only over HTTPS, because `wrangler dev` serves plain HTTP on 127.0.0.1 and a Secure
 * cookie would be silently dropped there — producing a login that appears to succeed and then bounces
 * straight back to the form.
 */
export async function sessionCookie(env: Env, url: URL): Promise<string> {
  const material = await sessionKeyMaterial(env);
  if (!material) throw new Error('no admin password set');
  const expiresAt = Date.now() + SESSION_TTL_SECONDS * 1000;
  const value = await signSession(material, expiresAt);
  const attrs = [
    `${SESSION_COOKIE}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (url.protocol === 'https:') attrs.push('Secure');
  return attrs.join('; ');
}

/** The `Set-Cookie` value that clears the session. */
export function clearSessionCookie(url: URL): string {
  const attrs = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (url.protocol === 'https:') attrs.push('Secure');
  return attrs.join('; ');
}

/** Read one cookie out of a `Cookie` header. */
function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

/**
 * Verify a session cookie.
 *
 * Fails closed on every malformed shape, and rejects an expired one BEFORE comparing signatures — an
 * expired cookie is not a credential, so there is nothing to compare.
 */
export async function verifySession(env: Env, cookieHeader: string | null): Promise<boolean> {
  const raw = readCookie(cookieHeader, SESSION_COOKIE);
  if (!raw) return false;

  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;

  const expiresAt = Number(parts[1]);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return false;

  const material = await sessionKeyMaterial(env);
  if (!material) return false;

  const expected = await signSession(material, expiresAt);
  // Constant-time over the full strings: a timing signal here would leak the HMAC byte by byte.
  const a = expected;
  const b = raw;
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  return diff === 0;
}

/**
 * Whether this request may use the console.
 *
 * BOTH mechanisms are accepted, deliberately. The cookie is what a human browser carries; Basic is what
 * the verification scripts and `rotate-admin-password.mjs` send, and keeping it means those tools did not
 * have to learn a login flow to keep working.
 */
export async function isAdmin(env: Env, request: Request): Promise<boolean> {
  if (await verifySession(env, request.headers.get('cookie'))) return true;
  return checkAdminAuth(env, request.headers.get('authorization'));
}

/** Whether a request wants JSON rather than a page, which decides 401-vs-redirect. */
export function wantsJson(request: Request, pathname: string): boolean {
  if (pathname.startsWith('/admin/api/')) return true;
  return (request.headers.get('accept') ?? '').includes('application/json');
}

// ──────────────────────────────────────────────────────────────────── first-run wizard

export type SetupState =
  | { kind: 'done' }
  | { kind: 'closed'; reason: string }
  | { kind: 'ready'; error?: string };

/**
 * Decide what the wizard may do for this request.
 *
 * FIRST COME, FIRST SERVED — and that is now the INTENDED behaviour, not an oversight.
 *
 * An earlier revision required a `SETUP_TOKEN` secret before the wizard would open, because the window
 * between "deploy finished" and "somebody set a password" is genuinely public: whoever reaches `/setup`
 * first becomes the administrator. That gate is still available (`SETUP_TOKEN`, below), but it is no longer
 * required, because requiring it made the very first step of a fresh deployment depend on a terminal
 * command that produces a value the operator then has to keep track of.
 *
 * WHAT PROTECTS THE WINDOW INSTEAD:
 *
 *   - The window CLOSES PERMANENTLY the moment a password exists. `hasAdminPassword()` is checked first,
 *     so there is no flag to clear and no way to re-open it — not even by whoever set the password.
 *   - `SETUP_TOKEN` still works if it is configured. A deployment that wants the belt-and-braces version
 *     sets the secret and the wizard demands it; nothing else changes.
 *   - The honest mitigation is operational: deploy and claim it in the same sitting. The README says so.
 *
 * The order matters and is load-bearing: "already configured" is checked BEFORE the token, so knowing the
 * token can never re-open a claimed deployment. It is a gate on a state that ceases to exist, not a
 * backdoor.
 */
export async function setupState(env: Env, token: string | null | undefined): Promise<SetupState> {
  if (await hasAdminPassword(env)) return { kind: 'done' };

  /**
   * OPTIONAL token. Unset means "no token required", which is the default; set means "and also prove you
   * know this". The distinction is `undefined` vs empty, so an operator who deliberately sets an empty
   * secret gets the same behaviour as not setting it — there is no configuration that silently locks the
   * wizard closed, because a locked-out first run has no recovery path other than editing D1 by hand.
   */
  const expected = env.SETUP_TOKEN;
  if (expected) {
    if (!token || !timingSafeEqualStr(String(token), expected)) {
      return {
        kind: 'closed',
        reason: '这个部署配置了 SETUP_TOKEN，需要正确的令牌才能初始化：/setup?token=<SETUP_TOKEN>',
      };
    }
  }
  return { kind: 'ready' };
}

/** Escape for interpolation into the setup page's HTML. */
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/**
 * The console's own stylesheet, inlined.
 *
 * A LOGIN PAGE CANNOT LOAD THE CONSOLE'S BUNDLE. The bundle lives under `/admin/assets/*`, which is behind
 * the very gate this page exists to pass — so a login page that referenced it would 401 on its own CSS and
 * render as unstyled HTML. Inlining ~1.5KB of rules is the whole fix, and it also means the page paints on
 * the first byte with no second request.
 *
 * The tokens mirror `web/src/theme.css` closely enough that the login page and the console look like one
 * product. They are duplicated rather than imported because the Worker cannot read the web build's CSS.
 */
const PAGE_CSS = `
  :root { color-scheme: light dark;
    --bg:#fff; --panel:#f7f7f9; --line:#e2e2e6; --fg:#1b1b1f; --muted:#6b6b73;
    --accent:#2563eb; --accent-fg:#fff; --bad-bg:#fee2e2; --bad-fg:#991b1b; }
  @media (prefers-color-scheme: dark) {
    :root { --bg:#17171a; --panel:#1f1f23; --line:#313137; --fg:#e9e9ee; --muted:#9a9aa4;
      --accent:#60a5fa; --accent-fg:#0d1117; --bad-bg:#3b1a1a; --bad-fg:#fca5a5; }
  }
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:grid; place-items:center;
    font:15px/1.6 ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
    background:var(--bg); color:var(--fg); padding:1.5rem; }
  .box { width:100%; max-width:23rem; }
  .brand { display:flex; align-items:center; gap:.55rem; margin-bottom:1.5rem; }
  .mark { display:grid; place-items:center; width:2rem; height:2rem; border-radius:.5rem;
    background:var(--accent); color:var(--accent-fg); font-weight:700; font-size:.9rem; }
  .brand b { font-size:.95rem; letter-spacing:-.01em; }
  h1 { font-size:1.1rem; margin:0 0 .25rem; }
  .lede { color:var(--muted); margin:0 0 1.25rem; font-size:.9rem; }
  label { display:block; margin:0 0 .35rem; font-size:.8rem; font-weight:600; color:var(--muted); }
  input { width:100%; padding:.6rem .7rem; font:inherit; border:1px solid var(--line);
    border-radius:.5rem; background:var(--panel); color:inherit; }
  input:focus-visible { outline:2px solid var(--accent); outline-offset:1px; }
  button { width:100%; margin-top:1.25rem; padding:.65rem 1rem; font:inherit; font-weight:600;
    border:0; border-radius:.5rem; background:var(--accent); color:var(--accent-fg); cursor:pointer; }
  button:disabled { opacity:.55; cursor:not-allowed; }
  .err { background:var(--bad-bg); color:var(--bad-fg); padding:.6rem .8rem;
    border-radius:.5rem; margin:0 0 1rem; font-size:.85rem; }
  .foot { margin-top:1.25rem; color:var(--muted); font-size:.8rem; }
  code { background:var(--panel); padding:.1rem .3rem; border-radius:.25rem;
    font-family:ui-monospace, Consolas, monospace; font-size:.85em; }
  a { color:var(--accent); }
`;

function pageShell(title: string, inner: string): string {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)}</title>
<style>${PAGE_CSS}</style></head>
<body><div class="box">
<div class="brand"><span class="mark">Q</span><b>CloudQQBot</b></div>
${inner}
</div></body></html>`;
}

/**
 * The login page.
 *
 * Server-rendered for the same reason the wizard is: the console's bundle is behind this gate.
 *
 * `next` is carried through so a deep link survives the round trip — someone who bookmarked
 * `/admin/sessions` should land there after signing in, not on the audit page.
 */
export function renderLoginPage(opts: { error?: string; next?: string } = {}): string {
  const next = opts.next && opts.next.startsWith('/') ? opts.next : '/admin';
  return pageShell(
    'CloudQQBot 登录',
    `<h1>登录</h1>
<p class="lede">输入管理员密码进入控制台。</p>
${opts.error ? `<div class="err">${escapeHtml(opts.error)}</div>` : ''}
<form method="post" action="/login">
  <input type="hidden" name="next" value="${escapeHtml(next)}">
  <label for="password">管理员密码</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
  <button type="submit">进入控制台</button>
</form>
<p class="foot">忘记密码？按 README 的「忘记管理员密码」一节，用 <code>wrangler d1 execute</code> 清掉
<code>app_state</code> 里的 <code>admin_password</code> 行，然后重新打开 <code>/setup</code>。</p>`,
  );
}

/**
 * The wizard page.
 *
 * Deliberately plain HTML rather than a Vue route: the console's bundle sits behind the admin gate the
 * wizard is trying to create, so a Vue wizard could not load until the thing it sets up already
 * existed. That is the whole reason this page is server-rendered.
 */
export function renderSetupPage(state: SetupState): string {
  if (state.kind === 'done') {
    return pageShell(
      'CloudQQBot 初始化',
      `<h1>已经初始化过了</h1>
<p class="lede">这个部署已经设置过管理员密码，初始化向导已关闭。</p>
<p><a href="/admin">前往控制台 →</a></p>
<p class="foot">忘记密码？用 <code>wrangler d1 execute</code> 清掉 <code>app_state</code> 里的
<code>admin_password</code> 行，然后重新打开本页。</p>`,
    );
  }

  if (state.kind === 'closed') {
    return pageShell(
      'CloudQQBot 初始化',
      `<h1>初始化未开放</h1>
<p class="lede">${escapeHtml(state.reason)}</p>`,
    );
  }

  return pageShell(
    'CloudQQBot 初始化',
    `<h1>设置管理员密码</h1>
<p class="lede">这个部署还没有管理员。设置这个密码的<strong>第一个人就成为管理员</strong>，之后向导永久关闭。</p>
${state.error ? `<div class="err">${escapeHtml(state.error)}</div>` : ''}
<form method="post" action="/setup">
  <label for="password">管理员密码</label>
  <input id="password" name="password" type="password" autocomplete="new-password" minlength="12" required autofocus>
  <label for="confirm" style="margin-top:.9rem">再输一次</label>
  <input id="confirm" name="confirm" type="password" autocomplete="new-password" minlength="12" required>
  <button type="submit">设置并进入控制台</button>
</form>
<p class="foot">至少 12 位。密码以 PBKDF2-SHA-256 哈希存在 D1 里，不存明文。
<br>⚠️ 在设置之前，任何能打开这个地址的人都可以认领这个部署 —— 部署完请立刻完成这一步。</p>`,
  );
}
