# PoW 求解

解读并满足 DeepSeek 网页端的算力挑战（Proof of Work）。这个语言区存在的原因很具体：免费版 Cloudflare Worker 每次调用只有 10 ms CPU，而一次完整求解要搜索的难度约 144,000——**这个数字恰好压在实测天花板（约 15 万次哈希）附近**，所以求解必须在一次调用内完成，且必须假设它可能被终止。这一约束塑造了下面几乎所有词汇。

## 语言

**挑战（Challenge）**：
DeepSeek 服务端为一次请求签发的算力题目，包含 `challenge`（目标摘要）、`salt`、`difficulty`、`expire_at`、`signature`、`target_path`。
_Avoid_：题目、puzzle、PoW token

**解答（Answer）**：
满足挑战的那个 nonce。它不是"算出一个小于目标的值"，而是**与目标摘要逐字节相等**的精确匹配。
_Avoid_：solution、result、nonce（nonce 是被搜索的候选值，解答是其中被选中的那一个）

**挑战前缀（Challenge Prefix）**：
`${salt}_${expire_at}_` 拼接成的字符串。它是消息的开头，且**每个挑战只算一次**。
_Avoid_：prefix、base

**消息块（Message Block）**：
136 字节的 Keccak 吸收块：挑战前缀 + 十进制 nonce + `0x06`，补零后末字节置 `0x80`。
_Avoid_：block、buffer、input

**区间（Range）**：
一次搜索负责的 nonce 半开区间 `[from, to)`。**这是分块与二分的单位**——一次搜索 = 一个区间。
_Avoid_：chunk（chunk 是"切分后的第几块"这个序号，range 是那段区间本身）

**分块编排器（Chunk Orchestrator）**：
把一次求解拆成若干升序区间、逐个搜索、在首个命中处停止的组件。它必须升序且必须短路，否则取到的可能不是最小解答。
_Avoid_：scheduler、driver、loop

**二分重试（Bisection）**：
一个区间被运行时终止时，把它对半切开重试，递归到能活下来为止。**这是唯一的兜底**：免费版没有任何时钟（`performance.cpuTime` 不存在，`performance.now()` 与 `Date.now()` 存在但不推进），所以"这次搜索花了多少 CPU"无法测量——**失败本身是唯一可用的信号**。
_Avoid_：retry、fallback（它们太泛；这里特指"把失败当信号用"）

**求解器会话（Solver Session）**：
为一个特定（挑战前缀, 挑战）对预先算好的常量，可被任意多个区间复用。它不含 nonce，因而不含进度。**scratch buffer 属于它，与区间大小无关**——这是"分块会省内存"这个直觉不成立的原因。
_Avoid_：context、state、ctx

**参考答案实现（Reference Implementation）**：
用 BigInt 写的、慢但显然正确的实现。它唯一的职责是给快速实现当裁判——**快速实现只有在与它逐字节相等时才算可用**。
_Avoid_：slow version、baseline

**官方模块（Official Module）**：
DeepSeek 网页端自己加载的 `sha3_wasm_bg.wasm`（26,612 字节，sha256 `B3FCA8CC…E72F7D`）。它是算法规范的最高裁判：任何实现都必须能让它复现出我们铸造的 nonce。**它只用于测试**——不再内嵌进 Worker，也不再提供给浏览器。
_Avoid_：the wasm、sha3_wasm、blob

**难度（Difficulty）**：
搜索空间的**上界**，不是工作量。服务端在最坏情况下选定一个 nonce 落在 `[0, difficulty)` 内，因此期望迭代数是 difficulty 的一半。
_Avoid_：cost、iterations（difficulty 是上界，迭代数是实际发生的次数）

**过期时刻（expire_at）**：
挑战的失效时间戳，**毫秒级** epoch，签发后 300 秒有效。它既是挑战前缀的一部分，**又是编排器的时间预算**——搜索在它之前必须停下，因为在那之后找到的 nonce 会被上游拒绝，继续烧 CPU 只是浪费。
_Avoid_：ttl、deadline、timeout

**区间预算（Range Budget）**：
单个区间在一次调用内允许消耗的 CPU 上限。它**不可测量**（没有时钟），所以只能靠二分重试被动逼近：区间设得保守只会多花调用次数，设得过大就会被杀。
_Avoid_：cpu limit、quota
