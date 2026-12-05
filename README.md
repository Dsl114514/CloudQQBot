# CloudQQBot

> 不用 API key 的 DeepSeek QQ 机器人，跑在 Cloudflare Workers 免费版上。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Cloudflare-Workers-f38020)](https://workers.cloudflare.com/)
[![Tests](https://img.shields.io/badge/tests-211%20passing-brightgreen)](#开发与测试)

**简体中文** · [English](README_en.md)

---

## 部署

两种方式：**Git 自动部署**（推代码就上线）或**本地 CLI 部署**（最直接）。

### 方式一：Workers Builds（推代码自动部署）

Cloudflare 的「Deploy to Cloudflare」按钮依赖它自己创建 Git 仓库，而这一步**目前会失败**（Cloudflare 侧的故障，报「目前无法创建 Git 仓库」）。所以走手动连接，它只读你现有的仓库、不建新仓。

1. 打开 [Workers & Pages](https://dash.cloudflare.com/?to=/:account/workers-and-pages)，选中你的 Worker
2. **Settings** → **Builds** → **Connect**
3. 授权 GitHub，选中 `CloudQQBot` 仓库，分支填 `main`
4. 构建配置：

   | 字段 | 值 |
   |---|---|
   | Build command | `npm run build` |
   | Deploy command | `npx wrangler deploy` |
   | Root directory | 留空 |

5. **Save**，然后推一个提交（或点 Retry）触发首次构建

> **Worker 名字必须和 `wrangler.toml` 里的 `name` 一致**，否则构建直接失败。这个仓库里是 `cloud-ds-qq-bot`。

> **`database_id` 已经填好了**（`a4f06bef-…`），所以 Workers Builds 能直接部署。但**如果你是在自己的账号上部署**，那会写进我的数据库——先运行 `npx wrangler d1 create cloud-ds-qq-bot` 换成你自己的 UUID。`npm run check:deploy` 会提醒这件事。

### 方式二：本地 CLI 部署（推荐先跑通这个）

```bash
git clone https://github.com/Dsl114514/CloudQQBot
cd CloudQQBot
npm install
npx wrangler login
npx wrangler d1 create cloud-ds-qq-bot     # 记下输出的 UUID
```

把 UUID 填进 `wrangler.toml`，然后：

```bash
npm run deploy
```

完整步骤（含自定义域名、QQ 回调配置、DeepSeek 令牌）见下面的**部署教程**。

### 部署后必做

| 项目 | 怎么做 |
|---|---|
| **认领管理员** | 打开 `https://你的域名/setup` 设密码——**第一个设密码的人就是管理员** |
| **QQ AppID / AppSecret** | 控制台「QQ 接入 → 机器人凭据」填，立刻生效 |
| **DeepSeek 会话令牌** | 控制台「状态」页粘一次（需先登录 chat.deepseek.com） |
| **QQ 回调地址** | QQ 开放平台填 `https://你的域名/qq/webhook` |

> ⚠️ **部署完请立刻打开 `/setup` 设密码。** 在那之前任何知道地址的人都能认领这个部署。

**部署失败的话**，按顺序查：

1. **构建日志里有没有 `npm run build`？** 没有它 `web/dist` 不存在，Worker 起不来。
2. **Worker 名字对得上吗？** Cloudflare 面板里的名字必须等于 `wrangler.toml` 的 `name`。
3. **D1 绑定连上了吗？** 首次请求会自动建表；报「找不到表」就是没连上。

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

1. **群友 @ 机器人** → QQ 开放平台 `POST /qq/webhook`
2. **Ed25519 验签**（用 AppSecret）—— 不通过直接 401
3. **黑白名单与频率检查** —— 拒绝时静默忽略（不回原因，但记进审计）
4. **读取会话** —— 上游要 `sessionId` 与上一条 `lastMessageId` **同时**存在才能延续上下文
5. **获取算力挑战** —— `create_pow_challenge`，每个请求都要一个新的
6. **在 Worker 内求解** —— Keccak-23，分块搜索，被杀就对半切重试
7. **提交对话请求** —— `chat/completion`，带上 PoW 头
8. **处理上游返回**
   - 正常 → 解析回复，存新的 `sessionId` / `messageId`
   - 空回答 → 说明 PoW 解被复用，重解一次
   - 限流或过期 → 降级重试（关闭思考 / 搜索）
9. **sendQQMessage** → 发回群里
10. **写 `call_log`** → 审计台可见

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

```
接入层                 上游层
├── /qq/webhook        ├── upstream/pow.ts       求解 + 预算
│   QQ 事件            ├── upstream/turn.ts      会话推进
└── /admin             └── upstream/complete.ts  降级链
    控制台 SPA              │
                            ▼
                    chat.deepseek.com
```

`upstream/` 是比「QQ」和「控制台」都低的一层。两个渠道共用同一条生成路径，而不是各自实现一遍——也让删掉其中一个渠道时，另一条不会跟着坏。


---

## 完整部署教程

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
