# 服务与接入

把 DeepSeek 网页端的会话能力包装成两样东西：一个 QQ 机器人，一个能查调用记录的后台。这个语言区的词汇围绕"谁在调用、以谁的名义、留下了什么痕迹"。

## 语言

**上游（Upstream）**：
被逆向的 DeepSeek 网页端服务本身（`chat.deepseek.com` 的内部接口）。它是唯一的事实来源，也是唯一会主动封禁我们的一方。
_Avoid_：backend、provider、DeepSeek API（那是指官方付费接口，是另一个东西）

**会话令牌（Session Token）**：
从浏览器 localStorage 取出的 `userToken`，以 `Authorization: Bearer` 形式使用。**约 6 小时失效，且没有任何免密码续期途径**——续期只能由人在浏览器里重新登录后粘贴。这不是缺陷，是上游没有提供的能力。
_Avoid_：api key、token、credential（这些词太宽，此处特指这个会过期的会话凭据）

**来源（Origin）**：
一次调用的发起方。**只有两类：QQ 用户、后台工作台。** 调用记录按来源分类。
_Avoid_：channel、client、caller

> 第三类「接入密钥」随 `/v1` 一起删除了。历史行里可能仍带 `access_key` 这个字符串，所以读取方必须容忍它，但**不再有任何新行写入它**。

**调用记录（Call Log）**：
一次调用的完整留痕：时间、来源、模型、token 用量、延迟、状态，以及完整请求体与完整响应体。**"调用记录"是产品需求里的原词，保留它。**
_Avoid_：日志、history、log entry（"日志"指运行日志，是另一回事）

**通道（Channel）**：
QQ 侧消息的进出方式。每个通道是一个独立适配器；v1 只有官方 Agent 通道，OneBot 系是预留的第二个实现。
_Avoid_：platform、adapter、connector

**QQ 机器人凭据（Bot Credentials）**：
QQ 开放平台签发的 `AppID` + `AppSecret`。**AppSecret 用来做 Ed25519 回调签名校验**，不是用来调模型的，尤其不是模型 API key——官方 FAQ 里"401 not authorized"最常见的原因就是把这两者搞混。
_Avoid_：bot token、api key、secret（必须连名带姓地叫 AppSecret）

**被动回复窗口（Passive Reply Window）**：
收到用户消息后，可以"免费"回一条消息的时间窗：群聊 5 分钟、单聊 60 分钟。**超出窗口就必须改用主动消息**，而主动消息受独立配额约束。
_Avoid_：reply timeout、session、ttl

**主动消息（Proactive Message）**：
不在被动回复窗口内主动推送的消息。受配额限制（群聊 60 次/分、每群每天 1000 条），因此超时降级到它是有代价的，不是免费的兜底。
_Avoid_：push、broadcast、notification

**工作台（Workbench）**：
后台里可以直接和模型对话的界面。它和调用记录共用同一条管道——工作台发出的消息本身也会产生调用记录。**它由 Worker 服务端求解算力挑战，浏览器不参与求解。**
_Avoid_：chat UI、playground、console

**审计台（Audit View）**：
后台里筛选、翻页、查看单条调用记录全文的界面。
_Avoid_：dashboard、admin、logs page

**管理员密码（Admin Password）**：
控制台的登录凭据。**以 PBKDF2-SHA-256 哈希存在 D1 的 `app_state.admin_password`，不是 Worker secret。** 这样"还没设置过密码"才是可查询的状态——而首启向导需要那个状态才能安全存在。
_Avoid_：ADMIN_PASSWORD（那是旧的 secret 名，已废弃）、密码（太宽，会和会话令牌混）

**初始化令牌（Setup Token）**：
`SETUP_TOKEN` secret，首启向导的**可选**加固。**默认不要求**——第一个设密码的人就是管理员（先到先得）。配了它，向导就要求令牌；不配，谁先到谁认领。**它不是后门**：向导先检查密码是否已存在，已存在就拒绝，所以知道令牌也无法重开一个已被认领的部署。
_Avoid_：setup password、初始化密码（它是令牌，不是密码）
