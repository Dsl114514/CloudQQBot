# CloudQQBot

> A DeepSeek QQ bot that needs no API key, running on the Cloudflare Workers free plan.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Cloudflare-Workers-f38020)](https://workers.cloudflare.com/)
[![Tests](https://img.shields.io/badge/tests-211%20passing-brightgreen)](#development)

[简体中文](README.md) · **English**

---

## Deployment

Two ways: **Git-based** (push to deploy) or **local CLI** (most direct).

### Option 1: Workers Builds (deploy on push)

Cloudflare's "Deploy to Cloudflare" button relies on Cloudflare creating a Git repository, and that step **currently fails** — it reports that it cannot create a Git repository (a fault on Cloudflare's side). Connect the repository manually instead: that flow only reads your existing repo and creates nothing.

1. Open [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages) and select your Worker
2. **Settings** → **Builds** → **Connect**
3. Authorise GitHub, pick the `CloudQQBot` repository, branch `main`
4. Build configuration:

   | Field | Value |
   |---|---|
   | Build command | `npm run build` |
   | Deploy command | `npx wrangler deploy` |
   | Root directory | leave blank |

5. **Save**, then push a commit (or hit Retry) to trigger the first build

> **The Worker name in the dashboard must match `name` in `wrangler.toml`**, or the build fails outright. Here that is `cloud-ds-qq-bot`.

> **`database_id` is already filled in** (`a4f06bef-…`), which is what lets Workers Builds deploy directly. But **if you are deploying to your own account**, that id points at the upstream owner's database — run `npx wrangler d1 create cloud-ds-qq-bot` first and use your own UUID. `npm run check:deploy` warns about this.

### Option 2: Local CLI (get this working first)

```bash
git clone https://github.com/Dsl114514/CloudQQBot
cd CloudQQBot
npm install
npx wrangler login
npx wrangler d1 create cloud-ds-qq-bot     # note the UUID it prints
```

Paste that UUID into `wrangler.toml`, then:

```bash
npm run deploy
```

The full walkthrough — custom domain, QQ callback, DeepSeek token — is in the deployment walkthrough below.

### After deploying

| Item | How |
|---|---|
| **Claim the admin account** | Open `https://your-domain/setup` and set a password — **whoever does it first becomes the administrator** |
| **QQ AppID / AppSecret** | Enter them in the console under "QQ 接入 → 机器人凭据" — effective immediately |
| **DeepSeek session token** | Paste it once in the console's status page (needs a logged-in chat.deepseek.com) |
| **The QQ callback URL** | Set it in the QQ Open Platform to `https://your-domain/qq/webhook` |

> ⚠️ **Open `/setup` and set a password immediately after deploying.** Until you do, anyone who knows the URL can claim the deployment.

**If the deploy fails**, check in this order:

1. **Does the build log show `npm run build`?** Without it `web/dist` does not exist and the Worker cannot start.
2. **Does the Worker name match?** The dashboard name must equal `name` in `wrangler.toml`.
3. **Is the D1 binding connected?** Tables are created on the first request; a "no such table" error means the binding is missing.

---

## What this is

CloudQQBot connects a QQ group bot to the `chat.deepseek.com` web endpoint. It needs **no DeepSeek API key** and costs nothing monthly — the whole service runs within Cloudflare Workers' free tier, with data in a free D1 database.

The trade-off: the web endpoint is not a public API. It gates automated requests behind a proof-of-work challenge. This project solves that challenge inside the Worker, at the moment a message arrives.

Open the deployed URL and you get the console: audit log, sessions, scheduled tasks, settings. No config files to hand-write, no CLI to memorise.

### Features

| Feature | Notes |
|---|---|
| **Group chat** | Replies when @-mentioned, with context; upstream needs both the session id and the last message id to carry a thread |
| **Direct messages** | Separate thread from group chat — the two never share context |
| **Scheduled tasks** | Daily / weekly / interval proactive messages; fixed text, or let the model read the room |
| **Interjections** | One unprompted line a day, at a random or fixed time |
| **Audit** | One row per call: origin, model, latency, tokens, status, full request and response bodies; searchable, exportable |
| **History** | Raw JSON extracted into readable conversations |
| **Stats** | Daily volume, latency P50/P95, breakdown by origin / status / busiest users |
| **Access control** | Open or allowlist-only; the deny list always wins |
| **No browser PoW** | Solving happens server-side; the browser loads no wasm |

## How it works

### One message, end to end

1. **Member @-mentions the bot** → QQ Open Platform `POST /qq/webhook`
2. **Ed25519 signature check** (via AppSecret) — fails closed with 401
3. **Access rules and rate check** — a denial is silently ignored (no reason sent, but logged)
4. **Load the thread** — upstream needs `sessionId` and the previous `lastMessageId` **both** present to carry context
5. **Fetch a challenge** — `create_pow_challenge`, fresh for every request
6. **Solve inside the Worker** — Keccak-23, chunked search, bisecting on kill
7. **Post the turn** — `chat/completion` with the PoW header
8. **Handle the upstream reply**
   - ok → parse it, store the new `sessionId` / `messageId`
   - empty body → the solution was reused; solve again
   - throttled or expired → degrade and retry (without thinking or search)
9. **sendQQMessage** → back to the group
10. **Write `call_log`** → visible in the audit view

### Why the PoW has to be solved in the Worker

Every request to the web endpoint needs a fresh, single-use solution. A free-tier Worker gets **10 ms of CPU per invocation**, and one solve is a few hundred thousand Keccak hashes. Whether that fits is an empirical question.

The numbers in this README are measured, not estimated:

| Quantity | Value | Source |
|---|---|---|
| One full solve on a laptop | ~350 ms (19.8 µs/hash) | local measurement |
| CPU ceiling of a Cloudflare isolate | **~150,000 hashes** (≈67 ns/hash) | ramped until 1102/503 |
| Clock inside the Worker | **unusable** | `cpuTime`, `performance.now()`, `Date.now()` all too coarse |
| Hashes implied by the difficulty | ~144,000 | the challenge's difficulty field |

The conclusion: **it fits, with about 4% headroom.** So the solver budgets in *range size* rather than time — there is no clock to read. One invocation searches 60,000 nonces; if it gets killed, the range is halved and retried recursively. Too small a range just costs a few more invocations; too large a one trips 1102 outright.

`expire_at` is wired in as a real deadline: if there is not enough time left, the solve does not start. An expired solution still returns **HTTP 200 with an empty body** — the single hardest failure in this project to diagnose.

### Layers

```
Transport                Upstream
├── /qq/webhook          ├── upstream/pow.ts       solve + budget
│   QQ events            ├── upstream/turn.ts      thread progression
└── /admin               └── upstream/complete.ts  degradation chain
    console SPA                │
                               ▼
                       chat.deepseek.com
```

`upstream/` sits below both the QQ channel and the console. Both share one generation path instead of each implementing its own — which is also why removing one channel does not break the other.


---

## Deployment walkthrough

Two ways. **Online** is the real production shape; **local** is for changing code and running tests.

### Prerequisites

- Node.js 20+
- A Cloudflare account (the free plan is enough)
- A **QQ bot application** — create one at [q.qq.com](https://q.qq.com/) via the official Agent channel; you get an AppID and AppSecret
- A DeepSeek web account (to grab a session token)

---

### 1. Online (Cloudflare)

#### Install and create the database

```bash
git clone <your-repo-url> CloudQQBot
cd CloudQQBot
npm install

npx wrangler login          # authorise once in a browser
npx wrangler d1 create cloud-ds-qq-bot
```

That last command prints a UUID. **Copy it.**

> **Never reuse someone else's `database_id`.** Nothing will complain — the deploy succeeds, the console
> opens, and every row lands in a database you do not own. `npm run check:deploy` exists to stop exactly
> this: it refuses to deploy while the file still holds a placeholder.

#### Configure

```bash
cp wrangler.toml wrangler.local.toml
```

Edit `wrangler.local.toml`:

```toml
name = "cloud-ds-qq-bot"

[[d1_databases]]
binding = "DB"
database_name = "cloud-ds-qq-bot"
database_id = "paste-the-uuid-from-the-previous-step"

# Optional custom domain. Delete this block to use *.workers.dev instead.
[[routes]]
pattern = "bot.example.com"
custom_domain = true
```

#### Deploy

```bash
npm run deploy:local
```

The first run downloads dependencies and builds the front end; a few minutes. It prints your URL when done.

#### Claim the admin account

Open `https://your-domain/setup` and set a password of at least 12 characters.

> ⚠️ **Whoever opens that page first and sets a password becomes the administrator.** Until then the URL is
> public. Do this **immediately** after deploying — not the next day.
>
> If the URL will be reachable before you can claim it (DNS that resolves instantly, a public repo pointing
> at the host), harden it first:
> ```bash
> npx wrangler secret put SETUP_TOKEN
> ```
> With that set, `/setup` also demands the token. Without it, it does not.

You are signed in as soon as the password is set.

#### Add the QQ credentials

**Do it in the console — no CLI needed.** Sidebar → "QQ 接入" → "机器人凭据", enter the AppID (digits only) and AppSecret, save. Effective immediately.

#### Point QQ at the Worker

In the QQ Open Platform → Developer Settings → callback configuration:

- **Callback URL**: `https://your-domain/qq/webhook`
- **Events**: at least group @-messages and direct messages

> **One application has exactly one callback URL.** If you previously pointed it at another bot, changing it
> will silently deafen that one — no error, just no messages. Use two applications if you need two bots.

#### Add the DeepSeek token

Console → "状态" → "DeepSeek 会话令牌". On [chat.deepseek.com](https://chat.deepseek.com), run:

```js
localStorage.getItem('userToken')
```

Paste **the whole result** (with or without the `{"value":"…"}` wrapper — the value is extracted). Saving verifies it against upstream once.

> Upstream documents ~6 hours; in practice it survives days. **The lifetime is unpredictable**, so treat
> "still working" as luck rather than a guarantee. Paste a fresh one when it lapses.

#### Verify

```bash
curl https://your-domain/health
# {"ok":true,"cpuTimeAvailable":false,...}

BASE_URL=https://your-domain npm run verify:console
```

---

### 2. Local (development)

No Cloudflare account needed — D1 is emulated by a local SQLite file.

```bash
npm install
cp wrangler.local.toml.example wrangler.local.toml
```

Any UUID works for `database_id` locally (nothing validates it).

```bash
cat > .dev.vars <<'EOF'
# Local development only. Git-ignored.
SETUP_TOKEN=localdev
EOF
```

```bash
npm run dev
# Ready on http://127.0.0.1:8787
```

Open `http://127.0.0.1:8787/setup?token=localdev` and set a password. After that, `http://127.0.0.1:8787/` is the console. `wrangler dev` hot-reloads both the Worker and the front end.

```bash
npm run check          # TypeScript
npm test               # 211 tests
npm run check:views    # all 11 views actually render (SSR)
npm run check:vue      # template compile guard
npm run build:web      # front end only
```

> `check:views` builds the SSR bundle first. If it reports `SSR bundle is STALE`, the sources are newer than
> the artefact — rerun `npm run build:web`.

---

## Forgot the admin password

Three ways, easiest first.

**1. Set an environment variable in the Cloudflare dashboard (browser only)**

Workers → your Worker → Settings → Variables → add `ADMIN_PASSWORD` with the new password. Effective immediately.

- It **overrides** the password stored in D1 and **closes the setup wizard**
- Setting it **invalidates every existing session** (sessions are signed with it)
- Delete it when you are done to fall back to the D1 password

**2. Delete the row with the CLI**

```bash
npx wrangler d1 execute cloud-ds-qq-bot --remote \
  --command "DELETE FROM app_state WHERE key='admin_password';"
```

Then reopen `/setup`.

**3. Change it normally**

While signed in, Settings → 管理员密码. Requires the current password; other devices are signed out.

---

## The console

| Page | What it is for |
|---|---|
| Audit | One row per call; filter by origin / status / body text; export JSON or CSV |
| History | Raw JSON extracted into readable conversations, grouped by thread |
| Stats | Daily volume, latency distribution, breakdown by origin and status |
| Sessions | Who has a thread, whether it is stale, pin or reset |
| Tasks | Create, edit, run now; the group is a dropdown, never free text |
| Workbench | Talk to the bot in the browser, over the same generation path |
| QQ | Identity, credentials, groups, interjection config |
| Settings | Global defaults, per-group overrides, access rules, password |
| Status | Token, solve path, verification support, data cleanup |

Dark mode follows the OS, with a manual override. Below `lg` the sidebar collapses into a hamburger menu.

---

## Project layout

```
src/
  index.ts            Hono routes and entry point
  upstream/           upstream core: PoW solving, thread progression, degradation
  pow/                solver, orchestrator, Keccak
  deepseek/           challenge acquisition and protocol details
  qq/                 webhook, outbound messages, sessions, tasks, interjections, access rules
  admin/              console API, auth, settings, export
  db/                 D1 access and schema
web/                  Vue 3 console (Vite)
shared/types.ts       types shared by both sides
```

## FAQ

**"The dashboard says the bot is offline."**
Not a fault. QQ has two mutually exclusive ways to receive messages: WebSocket and Webhook. That indicator is the WebSocket status light, and a Worker cannot hold a WebSocket. **Do not click "reconnect"** — switching to WebSocket means this project stops receiving messages.

**Replies are slow.**
Every message solves a fresh proof-of-work: 1–2 seconds normally. Turning on web search is noticeably slower.

**Upstream returns 200 with an empty reply.**
Solutions are single-use. Send the same one twice and upstream reports success with no content. If you see this, something reused a solution — a case this codebase is explicitly written to avoid.

**Callbacks started returning 401 after I changed the AppSecret.**
The AppSecret is what signs callbacks. The value in the console must match the one in the QQ Open Platform exactly. Re-save it under "QQ 接入" → "机器人凭据".

**Deploy succeeded but the console will not load.**
Check that `run_worker_first` covers `/admin` and `/admin/*`. Without it the assets bypass the Worker and are served directly — **including the login page**, which publishes the console front end.

---

## License

[MIT](LICENSE)
