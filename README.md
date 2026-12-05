# CloudQQBot

> 不用 API key 的 DeepSeek QQ 机器人，跑在 Cloudflare Workers 免费版上。
> A DeepSeek QQ bot that needs no API key, running on the Cloudflare Workers free plan.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Cloudflare-Workers-f38020)](https://workers.cloudflare.com/)
[![Tests](https://img.shields.io/badge/tests-211%20passing-brightgreen)](#开发与测试--development)

**简体中文** · [English](#english)

---

## 这是什么

CloudQQBot 把一个 QQ 群机器人接到 `chat.deepseek.com` 的网页接口上。它**不需要 DeepSeek API key**，也不按月付费——整个服务跑在 Cloudflare Workers 的免费额度内，数据存在一个免费的 D1 数据库里。

代价是：网页接口不是公开 API，它用「算力挑战」（Proof of Work）挡自动请求。这个项目把求解过程放进 Worker 里，在你发消息的那一刻现算。

打开部署好的地址就是控制台：看审计日志、管会话、配定时任务、改设置。没有配置文件要手写，没有 CLI 要记。

### 能做什么

| 能力 | 说明 |
|---|---|
| **群聊对话** | 被 @ 时回复，带上下文；上游需要会话 ID 与上一条消息 ID 同时存在才能延续，两个都存 |
| **私聊** | 单聊与群聊是**两条独立线程**，不互相污染 |
| **定时任务** | 每天/每周/按间隔主动发言；内容可固定，也可让模型读群聊接一句 |
| **主动发言（发牢骚）** | 每天随机或固定时刻冒一句，不需要有人 @ |
| **审计台** | 每次调用一行：来源、模型、延迟、token、状态码、完整请求与响应正文，可按正文搜索，导出 JSON/CSV |
| **对话历史** | 把原始 JSON 提取成可读的多轮对话 |
| **统计** | 按天调用量、延迟 P50/P95、按来源/状态码/最活跃用户 |
| **黑白名单** | 开放或仅白名单；黑名单永远优先 |
| **无浏览器 PoW** | 求解全在服务端，浏览器不加载 wasm |

---

## 它是怎么跑起来的

### 一次消息的完整路径

```mermaid
flowchart TD
    A["群友 @ 机器人"] --> B["QQ 开放平台<br/>POST /qq/webhook"]
    B --> C{"Ed25519 验签<br/>用 AppSecret"}
    C -->|失败| C1["401，不处理"]
    C -->|通过| D{"黑白名单<br/>与频率检查"}
    D -->|拒绝| D1["静默忽略<br/>（不回原因，记审计）"]
    D -->|通过| E["读取会话<br/>sessionId + lastMessageId"]
    E --> F{"需要算力挑战？"}
    F -->|每次都要| G["GET /api/v0/chat/create_pow_challenge"]
    G --> H["在 Worker 内求解<br/>Keccak-23 · 分块 · 被杀就二分"]
    H --> I["POST /api/v0/chat/completion<br/>带 PoW 头"]
    I --> J{"上游返回"}
    J -->|正常| K["解析回复<br/>存新 sessionId / messageId"]
    J -->|空回答| J1["PoW 解被复用？<br/>重解一次"]
    J -->|限流/过期| J2["降级：关闭思考/搜索重试"]
    K --> L["sendQQMessage<br/>发回群里"]
    L --> M["写 call_log<br/>审计可见"]
```

### 为什么 PoW 要在 Worker 里解

网页接口的每个请求都要一个一次性的解。免费版 Worker 每次调用只有 **10 ms CPU**，而一次求解要跑十几万次 Keccak 哈希——这件事能不能做，只能靠实测。

README 里的数字都是量出来的，不是估的：

| 项目 | 值 | 来源 |
|---|---|---|
| 本机一次完整求解 | 约 350 ms（19.8 µs/hash） | 本机实测 |
| Cloudflare isolate 的 CPU 天花板 | **约 15 万次哈希**（≈67 ns/hash） | 逐步加压至 1102/503 |
| Worker 里的时钟 | **不可用** | `cpuTime`、`performance.now()`、`Date.now()` 精度都不足以计时 |
| 难度对应的哈希数 | 约 14.4 万 | 上游 challenge 的难度字段 |

结论：**能解，但只剩约 4% 余量。** 所以求解器不用时间做预算（没有钟），而用「区间大小」：一次调用搜 60,000 个 nonce，被杀就把区间对半切、递归重试。区间设小了只是多几次调用，设大了会直接触发 1102。

`expire_at` 也被真的接成了预算：剩余时间不足就不开始，而不是解完才发现过期——**过期的解发出去，上游返回 HTTP 200 但内容是空的**，这是最难查的一类故障。

### 分层

```mermaid
flowchart LR
    subgraph 接入
        W["/qq/webhook<br/>QQ 事件"]
        C["/admin<br/>控制台 SPA"]
    end
    subgraph 上游
        P["upstream/pow.ts<br/>求解 + 预算"]
        T["upstream/turn.ts<br/>会话推进"]
        D["upstream/complete.ts<br/>降级链"]
    end
    W --> T
    C --> D
    T --> P
    T --> D
    D --> P
    P --> U["chat.deepseek.com"]
```

`upstream/` 是比「QQ」和「控制台」都低的一层。这样两个渠道共用同一条生成路径，而不是各自实现一遍——也让删掉其中一个渠道时，另一条不会跟着坏。

---

## 部署教程

两种方式，按你需要选。**线上部署**是真正在用的形态；**本地部署**用来改代码、跑测试。

### 前置条件

- Node.js 20 或更高
- 一个 Cloudflare 账号（免费版就够）
- 一个 **QQ 机器人应用**：到 [q.qq.com](https://q.qq.com/) 用官方 Agent 渠道创建，拿到 AppID 和 AppSecret
- 一个 DeepSeek 网页版账号（用来取会话令牌）

---

### 一、线上部署（Cloudflare）

#### 1. 装依赖、建数据库

```bash
git clone <你的仓库地址> CloudQQBot
cd CloudQQBot
npm install

npx wrangler login          # 浏览器授权一次
npx wrangler d1 create cloud-ds-qq-bot
```

最后一条会打印一个 UUID。**复制它**，下一步要用。

> **不要复用别人的 database_id。** 那不会报错——部署会成功，控制台也能打开，但数据全写进别人的库。`npm run check:deploy` 就是为了拦住这件事：它发现占位符会拒绝部署。

#### 2. 填配置

```bash
cp wrangler.toml wrangler.local.toml
```

编辑 `wrangler.local.toml`：

```toml
name = "cloud-ds-qq-bot"

# 你的 D1 UUID
[[d1_databases]]
binding = "DB"
database_name = "cloud-ds-qq-bot"
database_id = "把上一步的 UUID 粘在这里"

# 自定义域名（可选）。没有就删掉这一段，用 *.workers.dev
[[routes]]
pattern = "bot.example.com"
custom_domain = true
```

#### 3. 部署

```bash
npm run deploy:local
```

第一次会下载依赖并构建前端，几分钟。成功后会打印你的 URL。

#### 4. 认领管理员

打开 `https://你的域名/setup`，设一个至少 12 位的密码。

> ⚠️ **谁先打开这个页面设了密码，谁就是管理员。** 这一步之前地址是公开的。部署完请**立刻**完成，不要留到第二天。
>
> 如果地址会在你能认领之前就可访问（DNS 立刻生效、仓库公开指向它），先设一个 `SETUP_TOKEN` 加固：
> ```bash
> npx wrangler secret put SETUP_TOKEN
> ```
> 设了之后 `/setup` 会额外要求令牌；不设就不要求。

设完密码会直接登录进控制台。

#### 5. 填 QQ 凭据

**在控制台里填，不用命令行。** 左侧「QQ 接入」→「机器人凭据」，填 AppID（纯数字）和 AppSecret，保存即可，立刻生效。

#### 6. 配置 QQ 回调

到 QQ 开放平台的「开发设置」→「回调配置」：

- **回调地址**：`https://你的域名/qq/webhook`
- **事件**：至少勾选群聊 @ 消息、私聊消息

> **一个应用只能有一个回调地址。** 如果你之前给别的机器人配过，改成新地址会让**旧的收不到消息**——这是静默的，不会报错。要给两个机器人用，就建两个应用。

#### 7. 填 DeepSeek 令牌

控制台「状态」页 →「DeepSeek 会话令牌」，在 [chat.deepseek.com](https://chat.deepseek.com) 的控制台执行：

```js
localStorage.getItem('userToken')
```

把**整段结果**粘进去（带不带 `{"value":"…"}` 外壳都行，会自动取出）。保存时服务器会拿它向上游验证一次。

> 上游文档说约 6 小时失效，但实测能存活数天。**具体时长不可预测**，所以别把「还能用」当保证。失效后重新粘一次即可。

#### 8. 验证

```bash
curl https://你的域名/health
# {"ok":true,"cpuTimeAvailable":false,...}

BASE_URL=https://你的域名 npm run verify:console
```

---

### 二、本地部署（开发）

本地跑不需要 Cloudflare 账号，D1 会用一个本地 SQLite 文件模拟。

#### 1. 装依赖

```bash
npm install
cp wrangler.local.toml.example wrangler.local.toml
```

本地配置里的 `database_id` 随便填一个 UUID 即可（本地不校验）。

#### 2. 建 `.dev.vars`

```bash
cat > .dev.vars <<'EOF'
# 本地开发用。已在 .gitignore 里。
SETUP_TOKEN=localdev
EOF
```

#### 3. 起服务

```bash
npm run dev
# Ready on http://127.0.0.1:8787
```

打开 `http://127.0.0.1:8787/setup?token=localdev` 设密码。之后 `http://127.0.0.1:8787/` 就是控制台。

改前端代码 `wrangler dev` 会自动重载；改 Worker 代码也会。

#### 4. 开发与测试

```bash
npm run check          # TypeScript 类型检查
npm test               # 211 个测试
npm run check:views    # 11 个视图逐个真渲染（SSR）
npm run check:vue      # 模板编译守卫
npm run build:web      # 只构建前端
```

> `check:views` 会先构建 SSR bundle。如果它报 `SSR bundle is STALE`，说明源码比产物新——重跑 `npm run build:web` 即可。

---

## 忘记管理员密码

按顺序试，从最简单的开始。

**方法一：Cloudflare 控制台设环境变量（推荐，只需要浏览器）**

Workers → 你的 Worker → Settings → Variables → 添加 `ADMIN_PASSWORD`，值设成新密码。保存后立刻生效。

- 它会**覆盖** D1 里保存的密码，并且**关闭首启向导**
- 设置它会让**所有已有登录失效**（会话用它签名）
- 用完记得删掉，删除后回退到 D1 里原来的密码

**方法二：命令行删掉 D1 里的那一行**

```bash
npx wrangler d1 execute cloud-ds-qq-bot --remote \
  --command "DELETE FROM app_state WHERE key='admin_password';"
```

然后重新打开 `/setup` 设新密码。

**方法三：正常改密码**

已登录时，「设置」→「管理员密码」可以改，需要输当前密码。改完其他设备会自动下线。

---

## 控制台

| 页面 | 用途 |
|---|---|
| 审计台 | 每次调用一行，可按来源/状态码/正文筛选，导出 JSON/CSV |
| 对话历史 | 原始 JSON 提取成可读对话，按会话分组 |
| 统计 | 按天调用量、延迟分布、来源与状态码构成 |
| 会话 | 谁有线程、是否过期、保留或重置 |
| 定时任务 | 新建/编辑/立刻运行；群从下拉选，不能手输 |
| 工作台 | 直接在浏览器里和机器人对话，走同一条生成路径 |
| QQ 接入 | 身份、凭据、群列表、主动发言配置 |
| 设置 | 全局默认、按群覆盖、黑白名单、改密码 |
| 状态 | 令牌、求解路径、验签能力、数据清理 |

深色模式跟随系统，也可以手动切。窄屏下侧栏收成汉堡菜单。

---

## 项目结构

```
src/
  index.ts            Hono 路由与入口
  upstream/           上游核心：pow 求解、会话推进、降级链
  pow/                求解器、编排器、Keccak 实现
  deepseek/           challenge 获取与协议细节
  qq/                 webhook、出站消息、会话、任务、主动发言、黑白名单
  admin/              控制台 API、认证、设置、导出
  db/                 D1 访问与 schema
web/                  Vue 3 控制台（Vite 构建）
shared/types.ts       前后端共用的类型
```

---

## 常见问题

**「后台显示机器人离线」**
不是故障。QQ 有两套互斥的收消息方式：WebSocket 和 Webhook。后台那个「离线」是 WebSocket 的状态灯，而 Worker 只能用 Webhook。**千万别点「重新连接」**——切成 WebSocket 之后本项目就收不到消息了。

**回复很慢**
每条消息都要现解一次算力挑战，正常 1–2 秒。打开「联网搜索」会明显更慢。

**上游返回 200 但回复是空的**
PoW 的解是一次性的。同一个解发第二次，上游返回成功但内容为空。如果你看到这个，说明有地方复用了旧解——这是本项目代码里明确要避免的情况。

**改了 AppSecret 之后回调开始 401**
回调验签用的就是 AppSecret。控制台里填的值必须和 QQ 开放平台里的**完全一致**。改错了在「QQ 接入」→「机器人凭据」里重新保存即可。

**部署成功但控制台打不开**
确认 `run_worker_first` 配了 `/admin` 和 `/admin/*`。没有它，静态资源会被绕过 Worker 直接服务——**包括登录页**，等于把控制台前端公开了。

---

## 许可证

[MIT](LICENSE)

---

<a id="english"></a>

# English

> A DeepSeek QQ bot that needs no API key, running on the Cloudflare Workers free plan.

**English** · [简体中文](#cloudqqbot)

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

```mermaid
flowchart TD
    A["Member @-mentions the bot"] --> B["QQ Open Platform<br/>POST /qq/webhook"]
    B --> C{"Ed25519 signature<br/>via AppSecret"}
    C -->|fail| C1["401, dropped"]
    C -->|pass| D{"Access rules<br/>and rate check"}
    D -->|denied| D1["Silently ignored<br/>(reason logged, not sent)"]
    D -->|allowed| E["Load thread<br/>sessionId + lastMessageId"]
    E --> F{"Need a PoW?"}
    F -->|every turn| G["GET /api/v0/chat/create_pow_challenge"]
    G --> H["Solve inside the Worker<br/>Keccak-23 · chunked · bisect on kill"]
    H --> I["POST /api/v0/chat/completion<br/>with the PoW header"]
    I --> J{"Upstream reply"}
    J -->|ok| K["Parse reply<br/>store new sessionId / messageId"]
    J -->|empty body| J1["Solution reused?<br/>solve again"]
    J -->|throttled / expired| J2["Degrade: retry without<br/>thinking or search"]
    K --> L["sendQQMessage"]
    L --> M["Write call_log"]
```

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

```mermaid
flowchart LR
    subgraph Transport
        W["/qq/webhook<br/>QQ events"]
        C["/admin<br/>console SPA"]
    end
    subgraph Upstream
        P["upstream/pow.ts<br/>solve + budget"]
        T["upstream/turn.ts<br/>thread progression"]
        D["upstream/complete.ts<br/>degradation chain"]
    end
    W --> T
    C --> D
    T --> P
    T --> D
    D --> P
    P --> U["chat.deepseek.com"]
```

`upstream/` sits below both the QQ channel and the console. Both share one generation path instead of each implementing its own — which is also why removing one channel does not break the other.

---

## Deployment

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
