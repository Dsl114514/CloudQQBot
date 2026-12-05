/**
 * Worker entry point.
 *
 * Route map
 *   GET  /health                      liveness
 *   GET  /                            redirects to the console
 *   GET  /setup                       first-run wizard, only while no admin password is set
 *   POST /setup                       writes the first admin password
 *   POST /qq/webhook                  QQ official Agent-channel event callback
 *   GET  /qq/status                   bot identity and API host, as seen from Cloudflare
 *   GET  /qq/probe-group              diagnose a 11292 by asking both QQ hosts
 *   GET  /admin                       the console
 *   GET  /admin/api/*                 JSON for the console
 *   POST /admin/api/chat              the workbench's conversation endpoint
 *
 * WHAT IS DELIBERATELY ABSENT: `/v1/*` and `/pow/*`.
 *
 * Both existed so that an EXTERNAL driver could own the proof-of-work loop: `/pow/chunk` searched one
 * nonce range, and `/v1/chat/completions` answered 428 until the caller had assembled a solution. The
 * caller that made that worthwhile was `scripts/chat.mjs`, and there is no longer any such caller. The
 * Worker solves its own challenge — for QQ and for the console — in one invocation, which measurement
 * supports (the CPU ceiling is ~150,000 hashes against a difficulty of 144,000; see ADR-0007).
 *
 * Removing them also removed a whole credential: the long-lived ACCESS_KEY existed to authenticate
 * those endpoints, and with them gone the only secret left is the admin password.
 */

import { Hono } from 'hono';
import type { Env } from './types';
import { ensureSchema, resolveSessionToken, getState, setState, writeCallLog, resolveQqAppId } from './db/store';
import { getSession, dayKey, sessionTimeZone, WORKBENCH_SESSION_KEY } from './qq/session';
import { handleWorkbenchChat, statusForResult, type ChatRequest } from './api/chat';
import { handleQQWebhook, qqBotInfo, probeGroupAccess, probeProductionAccess } from './qq/webhook';
import {
  checkAdminAuth,
  basicAuthChallenge,
  isAdmin,
  wantsJson,
  sessionCookie,
  clearSessionCookie,
  hasAdminPassword,
  verifyPassword,
  adminPasswordOverride,
  timingSafeEqualStr,
  ADMIN_PASSWORD_KEY,
  setupState,
  renderSetupPage,
  renderLoginPage,
  setAdminPassword,
} from './admin/auth';
import {
  handleTokenUpdate,
  handlePasswordChange,
  handleQqCredentials,
  handlePurge,
  handleSessionPurge,
  handleSessionReset,
  handleWorkbenchReset,
  handleLegacyPurge,
  handleSessionPin,
  handleInterjectionConfig,
  handleInterjectionTest,
  handleInterjectionClear,
} from './admin/handlers';
import { ensureAmbientSchema } from './qq/ambient';
import { apiListCalls, apiGetCall, apiListSessions, apiStatus, apiHistory, apiStats } from './admin/api';
import { exportCalls, exportSessions } from './admin/export';
import {
  apiGetSettings,
  apiSetGlobalSettings,
  apiSetGroupSettings,
  apiGetAccess,
  apiSetAccess,
  apiListTasks,
  apiSaveTask,
  apiDeleteTask,
  apiRunTask,
  apiMigrateTasks,
} from './admin/settings-api';

const app = new Hono<{ Bindings: Env; ExecutionContext: ExecutionContext }>();

// Schema creation is idempotent and cheap, but doing it on every request would waste a
// round trip. A module-level promise means once per isolate.
//
// The failure path matters more than the success path: `??=` alone caches a REJECTED
// promise forever, so a single transient D1 error would make every later request in that
// isolate fail with a 500 — including /health. Clearing the slot on rejection lets the
// next request retry, which is what turns a blip into a retry instead of an outage.
let schemaReady: Promise<void> | null = null;
async function ready(env: Env): Promise<void> {
  schemaReady ??= ensureSchema(env.DB).then(() => ensureAmbientSchema(env.DB));
  try {
    await schemaReady;
  } catch (e) {
    console.error('ensureSchema failed; will retry on the next request', e);
    schemaReady = null;
    throw e;
  }
}

// ─────────────────────────────────────────────────────────────────────── utilities

const jsonError = (message: string, status = 400, extra: Record<string, unknown> = {}) =>
  Response.json({ error: { message, ...extra } }, { status });

/**
 * Compare two secrets without leaking how far they match.
 *
 * The obvious `if (a.length !== b.length) return false` gives away the length and then
 * stops at the first differing character, so response time reveals both the length and
 * the matching prefix of the ACCESS_KEY. Instead this folds the length difference into
 * the accumulator and always walks the longer string, so the work done depends only on
 * the (public) maximum length.
 *
 * WebCrypto's timingSafeEqual would be ideal but is not exposed in Workers, so the
 * comparison is written out.
 */
function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  // Length mismatch is itself a failure, but it is mixed in rather than returned early.
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    // Out-of-range indices read as 0, which keeps the loop trip count constant.
    diff |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  }
  return diff === 0;
}

function bearer(req: Request): string | null {
  const h = req.headers.get('authorization') ?? '';
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
}

/**
 * CPU time consumed so far by this invocation, in milliseconds, or null when the runtime
 * does not expose it.
 *
 * MEASURED IN PRODUCTION: this returns `undefined` on the deployed Worker, so `cpuMs` is
 * null and every caller must tolerate that. It is still probed rather than assumed absent,
 * because it is the only precise clock available and it may be enabled later.
 */
function cpuMs(): number | null {
  const c = (performance as unknown as { cpuTime?: number }).cpuTime;
  return typeof c === 'number' && Number.isFinite(c) ? c : null;
}

/**
 * Wall-clock milliseconds, and honestly labelled.
 *
 * MEASURED IN PRODUCTION: `performance.now()` is present but does not advance — a run of
 * 20,000 hashes reported a delta of exactly 0. The previous version of this function tested
 * `> 0` on a single reading, which a constant clock passes, and so it reported
 * `clockPrecise: true` while measuring nothing.
 *
 * `Date.now()` is therefore the only clock, and it advances in 1 ms steps. `precise` is
 * always false: with this runtime there is no precise clock, and claiming otherwise would
 * let a manufactured number be used to size chunks.
 */
function wallMs(): { ms: number; precise: false } {
  return { ms: Date.now(), precise: false };
}

// ───────────────────────────────────────────────────────────────────────── health

app.get('/health', (c) =>
  Response.json({
    ok: true,
    cpuTimeAvailable: cpuMs() !== null,
    now: Date.now(),
  }),
);


// ──────────────────────────────────────────────────────────────────── entry point

/**
 * The front door goes to the console.
 *
 * The deployment has exactly one human-facing surface, so making a visitor guess that it lives at
 * `/admin` would be an invented step. This is a redirect rather than a rendered page: the console is a
 * Vue app served from the asset binding, and rendering anything here would mean maintaining a second
 * entry point that can drift from it.
 */
app.get('/', (c) => c.redirect('/admin', 302));

/**
 * The first-run wizard.
 *
 * WHY THIS EXISTS AT ALL: the admin password is stored as a hash in D1 rather than as a Worker secret,
 * so that "no password has been set yet" is a DETECTABLE state. An unset secret and a secret set to the
 * empty string are indistinguishable, and without that distinction there is no safe way to offer a
 * setup screen.
 *
 * WHO BECOMES THE ADMINISTRATOR: the first person to set a password. No token is required by default.
 *
 * That window is real — between the deploy finishing and somebody claiming it, the URL is public and
 * whoever reaches it first wins. It is accepted because the alternative (a mandatory `SETUP_TOKEN`) made
 * the first step of every deployment depend on a terminal command and a value to keep track of, and
 * because the window closes permanently and irreversibly the moment a password exists.
 *
 * `SETUP_TOKEN` remains available as an OPTIONAL gate for deployments that will be reachable before they
 * can be claimed. Set the secret and the wizard demands it; leave it unset and it does not.
 *
 * The ordering in `setupState` is what makes the token safe rather than a backdoor: the stored password is
 * checked FIRST, so knowing the token can never re-open a claimed deployment.
 */
app.get('/setup', async (c) => {
  await ready(c.env);
  const state = await setupState(c.env, c.req.query('token'));
  /**
   * THE STATUS MUST MATCH THE STATE, not just the body.
   *
   * This returned 200 for every state, which meant a wrong token produced a "closed" page with a success
   * status. That is wrong in two ways: monitoring sees a healthy endpoint, and anything that checks
   * reachability — a link preview, a crawler, an uptime probe — reports the wizard as available when it is
   * not.
   *
   *   403  a SETUP_TOKEN is configured and the supplied one is wrong or missing
   *   409  a password already exists, so the wizard is permanently closed
   *   200  the wizard is open and this is the form
   */
  const status = state.kind === 'ready' ? 200 : state.kind === 'done' ? 409 : 403;
  return c.html(renderSetupPage(state), status);
});

app.post('/setup', async (c) => {
  await ready(c.env);
  const form = await c.req.formData();
  /**
   * The token is read from the form when present, because a deployment MAY configure `SETUP_TOKEN` as an
   * extra gate. It is not required by default: the first person to reach this page claims the deployment.
   */
  const token = String(form.get('token') ?? '');
  const password = String(form.get('password') ?? '');
  const confirm = String(form.get('confirm') ?? '');

  const state = await setupState(c.env, token);
  if (state.kind !== 'ready') return c.html(renderSetupPage(state), state.kind === 'done' ? 409 : 403);

  if (password.length < 12) {
    return c.html(renderSetupPage({ ...state, error: '密码至少 12 位。' }), 400);
  }
  if (password !== confirm) {
    return c.html(renderSetupPage({ ...state, error: '两次输入不一致。' }), 400);
  }

  /**
   * THE RACE THIS CLOSES, which matters more now that no token is required.
   *
   * `setupState` already checked `hasAdminPassword()` and returned `done` if a password existed. But between
   * that check and this write there is an await, so two people submitting the form at the same moment could
   * both pass the check and both write — the second silently overwriting the first. That is not a
   * theoretical concern for a page anyone can reach: it is exactly the "two people claim the same fresh
   * deployment" case.
   *
   * Re-checking here narrows the window but cannot eliminate it without a transaction, which D1 does not
   * offer across these two statements. The residual risk is a simultaneous double-claim, where the loser's
   * password stops working — recoverable by the documented `wrangler d1 execute` path, and it requires the
   * attacker to hit the window within milliseconds rather than days.
   */
  if (await hasAdminPassword(c.env)) return c.html(renderSetupPage({ kind: 'done' }), 409);

  await setAdminPassword(c.env, password);
  /**
   * Sign the new admin in immediately.
   *
   * Making them type the password they just chose would be a pointless second step — and worse, it would
   * look like the password might not have taken.
   */
  return new Response(null, {
    status: 303,
    headers: {
      location: '/admin',
      'set-cookie': await sessionCookie(c.env, new URL(c.req.url)),
    },
  });
});

// ─────────────────────────────────────────────────────────────────────── login

/**
 * The login page.
 *
 * A page rather than a Basic prompt. The prompt is the browser's UI: it cannot say "wrong password" (it
 * re-prompts forever, which reads as a broken page), cannot be styled, and offers no sign-out. See the
 * note on sessions in `admin/auth.ts`.
 *
 * `?next=` is honoured so a deep link survives the round trip.
 */
app.get('/login', async (c) => {
  await ready(c.env);

  // Already signed in? Go where they were headed rather than asking again.
  if (await isAdmin(c.env, c.req.raw)) {
    const next = safeNext(c.req.query('next'));
    return c.redirect(next, 302);
  }

  // No password at all means the wizard is the only way in, so send them there instead of to a form that
  // cannot possibly accept anything.
  if (!(await hasAdminPassword(c.env))) return c.redirect('/setup', 302);

  return c.html(renderLoginPage({ next: safeNext(c.req.query('next')) }));
});

app.post('/login', async (c) => {
  await ready(c.env);
  const form = await c.req.formData();
  const password = String(form.get('password') ?? '');
  const next = safeNext(String(form.get('next') ?? ''));

  /**
   * Check the override FIRST. When `ADMIN_PASSWORD` is configured it is the only accepted password — that is
   * what makes it a rescue: the stored hash is irrelevant, including when it is missing or unreadable.
   */
  const override = adminPasswordOverride(c.env);
  const record = await getState(c.env.DB, ADMIN_PASSWORD_KEY);
  if (!override && !record) return c.redirect('/setup', 303);

  const ok = override ? timingSafeEqualStr(password, override) : await verifyPassword(password, record as string);
  if (!ok) {
    /**
     * 401, and the message does not distinguish "wrong password" from "no such user" — there is only one
     * account, so the distinction does not exist and saying more would only help someone guessing.
     */
    return c.html(renderLoginPage({ error: '密码不正确。', next }), 401);
  }

  return new Response(null, {
    status: 303,
    headers: {
      location: next,
      'set-cookie': await sessionCookie(c.env, new URL(c.req.url)),
    },
  });
});

/**
 * Sign out.
 *
 * POST rather than GET: a GET logout can be triggered by any image tag on any page, which turns a harmless
 * link into a nuisance. The console sends a form.
 */
app.post('/logout', (c) =>
  new Response(null, {
    status: 303,
    headers: {
      location: '/login',
      'set-cookie': clearSessionCookie(new URL(c.req.url)),
    },
  }),
);

/**
 * Sanitise a `next` target.
 *
 * ONLY a same-origin absolute path is allowed. `//evil.example` and `https://evil.example` both pass a
 * naive `startsWith('/')` check and turn this into an open redirect — which is how a login page becomes a
 * phishing primitive: the link is genuinely on your domain, and it lands on an attacker's page right after
 * the password is typed.
 */
function safeNext(raw: string | null | undefined): string {
  const value = String(raw ?? '');
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return '/admin';
  return value;
}

// ─────────────────────────────────────────────────────────────────────── QQ bot

app.post('/qq/webhook', async (c) => {
  await ready(c.env);
  // The raw body must be read as text: the Ed25519 signature covers these exact bytes,
  // and re-serialising the parsed JSON changes them.
  const rawBody = await c.req.text();

  /**
   * STAMP EVERY INBOUND DELIVERY, BEFORE ANY VALIDATION.
   *
   * This answers the first question in every "the bot does not reply" investigation: is QQ reaching this
   * Worker at all? Without it, an unconfigured callback URL and a rejected signature both produce an empty
   * audit log, and the two have nothing in common except the symptom.
   *
   * Stamped before the signature check on purpose — a delivery whose signature fails is exactly the one
   * whose arrival matters most to establish.
   */
  c.executionCtx.waitUntil(
    setState(c.env.DB, 'qq_last_webhook_at', String(Date.now())).catch(() => {
      /* a diagnostic stamp must never break delivery */
    }),
  );

  const result = await handleQQWebhook({
    env: c.env,
    rawBody,
    signature: c.req.header('x-signature-ed25519') ?? null,
    timestamp: c.req.header('x-signature-timestamp') ?? null,
    waitUntil: (p) => c.executionCtx.waitUntil(p),
  });

  /**
   * RECORD EVERY REJECTED DELIVERY — AND ONLY THE REJECTIONS.
   *
   * "The bot does not reply" has two completely different causes that were previously indistinguishable:
   * QQ never reached the Worker at all (callback URL not configured, or pointing at another deployment),
   * versus it reached the Worker and was rejected (most often a signature mismatch after the AppSecret
   * changed). A rejected delivery left NO trace anywhere, so an empty audit log looked identical in both
   * cases and the only way to tell them apart was to guess.
   *
   * Successful deliveries already produce a `call_log` row downstream, so they are not duplicated here.
   * The non-2xx paths are exactly the ones that used to vanish.
   *
   * Written through `waitUntil` so a database write never delays the ACK: QQ retries aggressively when a
   * callback is slow, and a duplicate delivery is worse than a late log row.
   */
  if (result.status >= 400) {
    const reason = (result.body as { error?: string }).error ?? `HTTP ${result.status}`;
    c.executionCtx.waitUntil(
      writeCallLog(c.env.DB, {
        origin: 'qq',
        originRef: 'webhook',
        model: 'n/a',
        latencyMs: 0,
        status: result.status,
        error: `回调被拒：${reason}`,
        requestBody: { bytes: rawBody.length, eventType: safeEventType(rawBody) },
        responseBody: result.body,
      }).catch(() => {
        /* logging a rejection must never become a second failure */
      }),
    );
  }

  return Response.json(result.body as never, { status: result.status as never });
});

/** Best-effort event type for a rejected body, so the audit row says what was refused. */
function safeEventType(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as { t?: unknown; op?: unknown };
    if (typeof parsed.t === 'string') return parsed.t;
    if (typeof parsed.op === 'number') return `op:${parsed.op}`;
    return null;
  } catch {
    return null;
  }
}

/**
 * Report which QQ API host this deployment talks to, and confirm the bot identity it holds.
 *
 * This exists because "messages are rejected" has two very different causes that look
 * identical in the audit log: the wrong host (a sandbox bot cannot post to production, and
 * the error does not mention the host) versus a bad recipient openid. Asking the Worker
 * itself, from Cloudflare's network, is the only place the answer is trustworthy — a local
 * probe goes through whatever proxy the developer's machine has.
 *
 * MOVED BEHIND THE ADMIN GATE. These two endpoints used to accept either the access key or the admin
 * password, via a helper shared with `/pow/*`. With the access key gone there is no second credential,
 * and an operator diagnosing the bot is already looking at the console — so they live under `/admin`
 * where the single existing gate applies.
 */
app.get('/admin/api/qq/status', async (c) => {
  await ready(c.env);
  const info = await qqBotInfo(c.env);
  return Response.json({
    apiHost: info.apiHost,
    sandbox: info.sandbox,
    note: info.sandbox
      ? 'sends go to the SANDBOX host; a sandbox bot cannot message production users and vice versa'
      : 'sends go to the PRODUCTION host',
    appId: (await resolveQqAppId(c.env)) || null,
    identity: info.identity,
    // The link that opens the bot card in the QQ client, which is where a user adds it.
    shareUrl: info.shareUrl,
    error: info.error,
  });
});

/**
 * Diagnose a 11292 by asking BOTH QQ API hosts about one group.
 *
 * The error "沙箱环境不能访问此资源" is identical for two opposite situations — the resource is a
 * production group, or the group was never registered as a sandbox group — and the fixes are
 * mutually exclusive. Only asking each host distinguishes them.
 *
 * Read-only unless `?send=1`, which additionally attempts a proactive message on both hosts
 * (and will therefore post a real message if it succeeds).
 */
app.get('/admin/api/qq/probe-group', async (c) => {
  await ready(c.env);
  const groupOpenid = c.req.query('group_openid');
  if (!groupOpenid) return jsonError('provide ?group_openid=...');

  const probe = await probeGroupAccess(c.env, groupOpenid, {
    send: c.req.query('send') === '1',
    text: c.req.query('text'),
  });
  const production = c.req.query('production') === '1' ? await probeProductionAccess(c.env) : undefined;
  return Response.json({
    configuredHost: c.env.QQ_SANDBOX === 'true' ? 'sandbox' : 'production',
    ...probe,
    ...(production ? { production } : {}),
  });
});

/**
 * Serve the console's HTML shell from the static assets.
 *
 * The asset directory is `web/dist/admin` and Vite's base is `/admin/`, so the referenced URLs and the
 * stored paths agree: the shell is at `/admin/index.html` and the bundle at `/admin/assets/…`. An
 * earlier arrangement emitted to `web/dist` while the HTML referenced `/admin/assets/…`, so the
 * browser's bundle request fell through to the catch-all and received HTML — a MIME error that looks
 * nothing like a path problem.
 *
 * The shell is the same document for every console route because routing happens in the browser (a
 * hash router), so there is exactly one file to fetch. Going through the ASSETS binding keeps it
 * edge-cached and out of the Worker's CPU budget, which matters on a 10 ms allowance (ADR-0005).
 *
 * A missing build produces a readable explanation rather than a blank page, because a blank page reads
 * as "the app is broken" instead of "you have not run the build".
 */
async function serveConsoleShell(env: Env, request: Request): Promise<Response> {
  if (!env.ASSETS) {
    return new Response(
      '静态资源未绑定。请确认 wrangler.toml 的 assets 配置里有 `binding = "ASSETS"`（只有目录是不够的），并先运行 `npm run build:web`。',
      { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  // THE ASSET WORKER REDIRECTS `/admin/index.html` -> `/admin/` (307), because its `html_handling`
  // normalises an explicit index.html to the directory form. MEASURED through the binding:
  //
  //   /index.html             -> 404
  //   /admin/index.html       -> 307 -> /admin/
  //   /admin/assets/…js       -> 200
  //
  // A lookup that treats any non-2xx as a failure therefore reports "not found" for a file that exists.
  // `redirect: 'follow'` resolves it transparently.
  const res = await env.ASSETS.fetch(new Request(new URL('/admin/index.html', request.url), { redirect: 'follow' }));

  if (!res.ok) {
    return new Response(
      `没有找到控制台页面（/admin/index.html 返回 ${res.status}）。请先运行 \`npm run build:web\`，并确认 assets.directory 指向 web/dist。`,
      { status: 500, headers: { 'content-type': 'text/plain; charset=utf-8' } },
    );
  }

  // The shell must not be cached as immutable: a new deploy changes which hashed bundle it points at,
  // and a stale shell would reference a bundle that no longer exists.
  const headers = new Headers(res.headers);
  headers.set('cache-control', 'no-cache');
  // The content type comes from the asset worker; forcing text/html would break nothing here but would
  // hide a misconfigured asset if one ever resolved to a non-HTML file.
  return new Response(res.body, { status: 200, headers });
}

// ───────────────────────────────────────────────────────────────────────── admin

/**
 * The admin gate.
 *
 * TWO KINDS OF FAILURE, TWO KINDS OF ANSWER. This distinction is the reason the gate is written out
 * rather than being a one-liner:
 *
 *   - A BROWSER asking for a page gets a 303 to `/login?next=…`. Returning 401 there would show the
 *     browser's own credential prompt, which is exactly the UI the login page replaces.
 *   - A FETCH asking for JSON gets a real 401. A redirect would be followed silently by `fetch`, and the
 *     caller would then fail inside `JSON.parse` on the login page's HTML — reporting "unexpected token
 *     <" instead of "not signed in", which is the single most misleading error this console could emit.
 *
 * Both mechanisms are accepted: the session cookie (what a browser carries) and Basic auth (what the
 * verification scripts send, so they did not have to learn a login flow).
 *
 * It FAILS CLOSED: no stored password means no access at all, and the only way in is the wizard.
 */
async function adminGate(c: { env: Env; req: { raw: Request; header: (n: string) => string | undefined } }): Promise<Response | null> {
  if (await isAdmin(c.env, c.req.raw)) return null;

  const url = new URL(c.req.raw.url);
  if (wantsJson(c.req.raw, url.pathname)) return basicAuthChallenge();

  // Not signed in, and no password exists yet: the wizard is the only thing that can help.
  if (!(await hasAdminPassword(c.env))) return Response.redirect(`${url.origin}/setup`, 303);

  const next = encodeURIComponent(url.pathname + url.search);
  return Response.redirect(`${url.origin}/login?next=${next}`, 303);
}

app.use('/admin/*', async (c, next) => {
  await ready(c.env);
  const denied = await adminGate(c);
  if (denied) return denied;
  await next();
});
app.use('/admin', async (c, next) => {
  await ready(c.env);
  const denied = await adminGate(c);
  if (denied) return denied;
  await next();
});

/**
 * The console shell.
 *
 * `run_worker_first` routes `/admin*` through here FIRST, so the auth gate above has already run by
 * the time this executes. That ordering is the security property: without it, the asset worker would
 * serve the shell to anyone who asked (see the note in wrangler.toml).
 *
 * The shell is fetched from the ASSETS binding rather than embedded in the Worker, so the HTML and its
 * hashed bundle are cached at the edge and cost no CPU to serve. A missing build is reported as a
 * readable error instead of a blank page — a blank page is indistinguishable from a broken app.
 */
app.get('/admin', async (c) => serveConsoleShell(c.env, c.req.raw));

// ── JSON API for the console ──
//
// These are registered BEFORE the catch-all below. Hono matches routes in registration order, so a
// catch-all declared first would swallow `/admin/api/*` and answer every API call with the HTML shell —
// which the browser would then fail to parse as JSON, reporting a confusing error.
app.get('/admin/api/calls', (c) => apiListCalls(c.env, new URL(c.req.url)));
app.get('/admin/api/call', (c) => apiGetCall(c.env, new URL(c.req.url)));
app.get('/admin/api/sessions', (c) => apiListSessions(c.env));
app.get('/admin/api/status', (c) => apiStatus(c.env));
app.get('/admin/api/history', (c) => apiHistory(c.env, new URL(c.req.url)));
app.get('/admin/api/stats', (c) => apiStats(c.env, new URL(c.req.url)));
app.get('/admin/api/settings', (c) => apiGetSettings(c.env));
app.get('/admin/api/access', (c) => apiGetAccess(c.env));
app.get('/admin/api/tasks', (c) => apiListTasks(c.env));

// Exports stream a file, so they are GETs with query parameters rather than POSTs with a body.
app.get('/admin/api/export/calls', (c) =>
  exportCalls(c.env, {
    format: new URL(c.req.url).searchParams.get('format') === 'csv' ? 'csv' : 'json',
    origin: new URL(c.req.url).searchParams.get('origin') ?? undefined,
    status: Number(new URL(c.req.url).searchParams.get('status')) || undefined,
  }),
);
app.get('/admin/api/export/sessions', (c) =>
  exportSessions(c.env, new URL(c.req.url).searchParams.get('format') === 'csv' ? 'csv' : 'json'),
);

// Mutations, all answered as JSON.
app.post('/admin/api/settings/global', (c) => apiSetGlobalSettings(c.env, c.req.raw));
app.post('/admin/api/settings/group', (c) => apiSetGroupSettings(c.env, c.req.raw));
app.post('/admin/api/access', (c) => apiSetAccess(c.env, c.req.raw));
app.post('/admin/api/tasks/save', (c) => apiSaveTask(c.env, c.req.raw));
app.post('/admin/api/tasks/delete', (c) => apiDeleteTask(c.env, c.req.raw));
app.post('/admin/api/tasks/run', (c) => apiRunTask(c.env, c.req.raw));
app.post('/admin/api/tasks/migrate', (c) => apiMigrateTasks(c.env));

/**
 * The workbench's thread state, so the page can show what the SERVER thinks it is.
 *
 * The browser deliberately holds nothing about the conversation, so without this an operator has
 * no way to confirm a thread exists short of observing that the bot remembers something.
 */
app.get('/admin/workbench/session', async (c) => {
  await ready(c.env);
  const [session, tz] = await Promise.all([getSession(c.env, WORKBENCH_SESSION_KEY), Promise.resolve(sessionTimeZone(c.env))]);
  const day = dayKey(Date.now(), tz);
  // Whether the stored thread would actually be continued, not merely whether one exists. A thread from
  // yesterday is present but will NOT be reused, and showing "a session exists" without that distinction
  // would misreport exactly the case an operator is trying to diagnose.
  const continuing = Boolean(session && session.sessionId && session.day === day);
  return Response.json({
    sessionKey: WORKBENCH_SESSION_KEY,
    sessionId: session?.sessionId ?? null,
    lastMessageId: session?.lastMessageId ?? null,
    day: session?.day ?? null,
    today: day,
    timeZone: tz,
    current: continuing,
    // Why, in words — the flags alone require the reader to know the daily-reset rule to interpret them.
    reason: !session
      ? '还没有线程'
      : !session.sessionId
        ? '记录损坏（缺少会话 ID）'
        : session.day !== day
          ? `线程属于 ${session.day}，跨天已过期`
          : '今天的线程，会延续',
  });
});
app.post('/admin/workbench/reset', (c) => handleWorkbenchReset(c.env));

/**
 * The workbench's conversation endpoint.
 *
 * THE WORKBENCH USED TO CALL `/v1/chat/completions`. It was, in the README's words, "just another `/v1`
 * caller" — which was true and also the reason it broke when `/v1` was removed. It now has its own
 * endpoint behind the admin gate, and it no longer needs a proof-of-work header: the Worker solves its
 * own challenge, exactly as it does for QQ.
 *
 * The endpoint still writes call log rows, because the audit view is a deliverable and a console message
 * that left no trace would make the record lie by omission.
 */
app.post('/admin/api/chat', async (c) => {
  await ready(c.env);
  let body: ChatRequest;
  try {
    body = await c.req.json<ChatRequest>();
  } catch {
    return jsonError('body must be JSON');
  }
  if (typeof body?.content !== 'string') return jsonError('`content` is required');

  const result = await handleWorkbenchChat(c.env, body);
  return Response.json(result, { status: statusForResult(result) });
});

app.post('/admin/token', async (c) => handleTokenUpdate(c.env, await c.req.formData()));
/**
 * Change the admin password.
 *
 * Under `/admin` so it inherits the session gate, and a POST so it cannot be triggered by a link. The
 * handler re-issues the session cookie — see the note there on why that is not optional.
 */
app.post('/admin/qq/credentials', async (c) => handleQqCredentials(c.env, await c.req.formData()));
app.post('/admin/password', async (c) =>
  handlePasswordChange(c.env, await c.req.formData(), new URL(c.req.url)),
);
app.post('/admin/purge', async (c) => handlePurge(c.env, await c.req.formData()));
app.post('/admin/qq/purge-sessions', async (c) => handleSessionPurge(c.env, await c.req.formData()));
app.post('/admin/qq/reset-session', async (c) => handleSessionReset(c.env, await c.req.formData()));
app.post('/admin/qq/pin-session', async (c) => handleSessionPin(c.env, await c.req.formData()));
app.post('/admin/qq/purge-legacy', (c) => handleLegacyPurge(c.env));
app.post('/admin/qq/interject', async (c) => handleInterjectionConfig(c.env, await c.req.formData()));
app.post('/admin/qq/interject-test', async (c) => handleInterjectionTest(c.env, await c.req.formData()));
app.post('/admin/qq/interject-clear', async (c) => handleInterjectionClear(c.env, await c.req.formData()));

/**
 * An unknown API path is a JSON 404, never the HTML shell.
 *
 * WITHOUT THIS, a request to a mistyped or wrong-method API path falls through to the console catch-all and
 * receives HTML with status 200. A client then fails inside `JSON.parse` with a message about an unexpected
 * `<`, which names neither the path nor the real problem — and a status of 200 hides it from any monitoring.
 * Registered before the catch-all below.
 */
app.all('/admin/api/*', (c) =>
  c.json(
    {
      error: 'no such API endpoint',
      method: c.req.method,
      path: new URL(c.req.url).pathname,
      hint: 'This path may exist with a different HTTP method — the mutations are POSTs.',
    },
    404,
  ),
);

/**
 * Any other console path: serve the matching asset if there is one, else the shell.
 *
 * THE ASSET LOOKUP USES THE ORIGINAL PATH — no stripping. Measured directly through the binding:
 *
 *   /index.html                    -> 404
 *   /admin/index.html              -> 307 -> /admin/
 *   /admin/assets/index-*.js       -> 200  text/javascript
 *
 * so `env.ASSETS.fetch()` expects exactly what the browser asked for, and `/admin/index.html` is a
 * REDIRECT to the directory form rather than a file. An earlier attempt stripped the `/admin` prefix
 * and looked up `/assets/…`, which 404s — and that 404 was misread as "the asset is not deployed",
 * when in fact the deployed layout was right the whole time.
 *
 * WHY AN ASSET LOOKUP IS NEEDED AT ALL: `run_worker_first` sends every `/admin/*` request to the Worker,
 * so the Worker has to decide what is an asset and what is a client route — the asset worker no longer
 * gets a chance first. Returning the shell unconditionally made `/admin/assets/index-*.js` answer with
 * 731 bytes of HTML, so the browser received HTML where it expected JavaScript and the console failed to
 * boot with a MIME error that named neither the path nor the cause.
 */
app.get('/admin/:rest{.*}', async (c) => {
  if (!c.env.ASSETS) return serveConsoleShell(c.env, c.req.raw);

  // A 307 from the asset worker is a normalisation, not a failure, so it is followed rather than
  // reported. Any non-404 result is a real asset and is returned as-is.
  const asset = await c.env.ASSETS.fetch(new Request(c.req.raw, { redirect: 'follow' }));
  if (asset.status !== 404) return asset;

  // A miss means this was a client route such as `/admin/qq`, which exists only in the browser's hash
  // router — the shell is the right answer, so a bookmarked page keeps working.
  return serveConsoleShell(c.env, c.req.raw);
});

// ───────────────────────────────────────────────────────────── 404 with a route map

app.notFound((c) =>
  c.json(
    {
      error: 'not found',
      routes: [
        'GET  /health',
        'GET  /',
        'GET  /setup',
        'POST /setup',
        'POST /qq/webhook',
        'GET  /admin',
        'GET  /admin/api/status',
        'GET  /admin/api/calls',
        'GET  /admin/api/call',
        'GET  /admin/api/sessions',
        'GET  /admin/api/history',
        'GET  /admin/api/stats',
        'GET  /admin/api/settings',
        'GET  /admin/api/access',
        'GET  /admin/api/tasks',
        'GET  /admin/api/qq/status',
        'GET  /admin/api/qq/probe-group',
        'POST /admin/api/chat',
      ],
      note: 'The /v1 and /pow endpoints were removed in this fork; the Worker solves its own challenges.',
    },
    404,
  ),
);

app.onError((err, c) => {
  console.error('unhandled', err);
  return jsonError(err instanceof Error ? err.message : String(err), 500, { unhandled: true });
});

export default app;

export { safeEqual, bearer };
