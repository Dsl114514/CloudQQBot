<script setup lang="ts">
/**
 * The workbench: chat with the model from the browser.
 *
 * WHAT CHANGED IN THIS FORK, and why the file got much smaller.
 *
 * It used to solve the proof-of-work challenge ITSELF, in the browser, using DeepSeek's own wasm module
 * served from `/admin/sha3_wasm_bg.wasm`. That was necessary because `/v1/chat/completions` demanded a
 * pre-solved `x-ds-pow-response` header, and the Worker was assumed unable to solve one inside its CPU
 * budget. Both premises are gone: `/v1` no longer exists, and measurement showed the Worker CAN solve a
 * challenge in one invocation (the ceiling is ~150,000 hashes against a difficulty of 144,000 — ADR-0007).
 *
 * So the browser now just sends text. The Worker solves its own challenge, exactly as it does for QQ. The
 * wasm module, the three-step challenge/assemble/complete dance, and the SSE frame parser are all gone
 * from this file.
 *
 * THAT REMOVAL IS THE POINT, not a side effect. Two solvers meant two implementations of the same
 * algorithm, and this project's most expensive defects have all been "two things that were supposed to
 * agree" (see the five PoW bugs in the README). One solver, exercised by every path, is the only version
 * that cannot drift.
 *
 * The session still lives on the SERVER (via `sessionKey`), so a page reload resumes the conversation
 * instead of starting over — which is why nothing about the thread is kept in this component.
 */
import { ref, onMounted, nextTick, computed } from 'vue';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import Textarea from '../components/ui/Textarea.vue';
import { chat, api, type StatusResponse } from '../api';

interface Msg {
  kind: 'user' | 'bot' | 'err';
  text: string;
}

/**
 * What the SERVER thinks the workbench thread is.
 *
 * Shown because the browser deliberately holds nothing about the conversation — the thread lives in D1 and
 * is addressed by `sessionKey`. Without this, "does it still remember?" can only be answered by observing
 * that the bot recalls something, which is indistinguishable from a coincidence.
 */
interface ServerSession {
  sessionKey: string;
  sessionId: string | null;
  lastMessageId: string | null;
  day: string | null;
  today: string;
  timeZone: string;
  /** Whether the stored thread would actually be CONTINUED — not merely whether one exists. */
  current: boolean;
  /** The same answer in words, so the rule does not have to be known to read the panel. */
  reason: string;
}

const messages = ref<Msg[]>([]);
const input = ref('');
const hint = ref('');
const busy = ref(false);
const model = ref('deepseek-web');
const thinking = ref(false);
const search = ref(false);
const chatEl = ref<HTMLElement | null>(null);
const status = ref<StatusResponse | null>(null);
const serverSession = ref<ServerSession | null>(null);

/** Refresh what the server believes about this thread. */
async function loadServerSession() {
  try {
    serverSession.value = await api.get<ServerSession>('/admin/workbench/session');
  } catch {
    // The status banner already reports a systemic failure; a missing thread record is not worth a second
    // error message, and the panel simply stays blank.
    serverSession.value = null;
  }
}

async function scrollDown() {
  await nextTick();
  chatEl.value?.lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'end' });
}

async function send() {
  const text = input.value.trim();
  if (!text || busy.value) return;
  input.value = '';
  messages.value.push({ kind: 'user', text });
  const bot: Msg = { kind: 'bot', text: '' };
  messages.value.push(bot);
  busy.value = true;
  await scrollDown();

  const started = Date.now();
  try {
    hint.value = '求解算力挑战并请求模型…';

    // One request. The Worker solves the challenge, runs the turn, and writes the audit row.
    const result = await chat({
      content: text,
      model: model.value,
      sessionKey: 'workbench',
      thinking: thinking.value,
      search: search.value,
    });

    bot.text = result.text || '（空响应）';
    const ms = Date.now() - started;
    hint.value =
      `完成 · ${ms} ms · 记录已写入审计台` +
      (result.discardedThread ? ' · 注意：旧线程被丢弃，已开新会话' : '');
    if (!result.text) {
      bot.kind = 'err';
      bot.text = result.error ?? '模型返回了空回复';
    }
  } catch (e) {
    bot.kind = 'err';
    bot.text = e instanceof Error ? e.message : String(e);
    hint.value = '';
  } finally {
    busy.value = false;
    await scrollDown();
    // Refreshed after the turn, because the server's record changed as a result of it — this is where the
    // panel earns its place: the new message id is the evidence that the thread advanced.
    void loadServerSession();
  }
}

async function newSession() {
  if (!confirm('更换会话：当前上下文会被丢弃，下一条消息从空白开始。继续？')) return;
  try {
    await api.post('/admin/workbench/reset');
    messages.value = [];
    hint.value = '已更换会话 —— 下一条消息会开一个新会话';
    await loadServerSession();
  } catch (e) {
    hint.value = '更换失败：' + (e instanceof Error ? e.message : String(e));
  }
}

/** Ctrl/Cmd+Enter sends; plain Enter inserts a newline. */
function onKey(e: KeyboardEvent) {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send();
}

const modeLabel = computed(() => {
  const on: string[] = [];
  if (thinking.value) on.push('深度思考');
  if (search.value) on.push('联网搜索');
  return on.length ? on.join(' · ') : '普通模式';
});

onMounted(async () => {
  try {
    status.value = await api.get<StatusResponse>('/admin/api/status');
  } catch {
    /* the banner in the shell already reports a status failure */
  }
  await loadServerSession();
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">工作台</h1>
      <span class="text-xs text-fg-muted">由 Worker 求解挑战，会话在服务端</span>
    </div>

    <Card>
      <p class="mb-3 text-sm text-fg-muted">
        由 Worker 自己求解算力挑战，和 QQ 消息走同一条路 —— 浏览器不再需要加载 wasm。
        会话由服务端管理，<b class="text-fg">刷新页面不会丢</b>。
      </p>

      <div class="flex flex-wrap items-end gap-3">
        <Field label="模型标签" class="w-44">
          <Input v-model="model" />
        </Field>
        <label class="flex items-center gap-2 pb-2 text-sm">
          <input v-model="thinking" type="checkbox" class="size-4 accent-[var(--accent)]" />
          深度思考
        </label>
        <label class="flex items-center gap-2 pb-2 text-sm">
          <input v-model="search" type="checkbox" class="size-4 accent-[var(--accent)]" />
          联网搜索
        </label>
        <Button variant="secondary" @click="newSession">更换会话</Button>
        <Button variant="ghost" @click="messages = []">清空显示</Button>
        <Badge tone="neutral">{{ modeLabel }}</Badge>
      </div>
    </Card>

    <!-- What the SERVER holds. The browser keeps no conversation state, so this is the only way to confirm a
         thread exists and is being continued. -->
    <Card v-if="serverSession">
      <template #header>
        <h2 class="text-sm font-semibold">服务端线程</h2>
        <Badge :tone="serverSession.current ? 'good' : 'warn'">
          {{ serverSession.current ? '会延续' : '下条消息开新会话' }}
        </Badge>
        <span class="text-xs text-fg-subtle">{{ serverSession.reason }}</span>
      </template>

      <dl class="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[auto_1fr]">
        <dt class="text-fg-muted">会话 ID</dt>
        <dd>
          <code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ serverSession.sessionId ?? '（还没有线程）' }}</code>
        </dd>
        <dt class="text-fg-muted">上一条消息</dt>
        <dd><code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ serverSession.lastMessageId ?? '—' }}</code></dd>
        <dt class="text-fg-muted">日期</dt>
        <dd>
          {{ serverSession.day ?? '—' }}
          <span class="text-xs text-fg-subtle">（今天 {{ serverSession.today }}，{{ serverSession.timeZone }}）</span>
        </dd>
      </dl>

      <p class="mt-2 text-xs text-fg-subtle">
        上游需要 <strong class="text-fg-muted">会话 ID 和上一条消息 ID 同时</strong>才能延续上下文 —— 缺任何一个都会静默丢掉历史，
        表面上像是「机器人忘了」。
      </p>
    </Card>

    <!-- The transcript. `ref="chatEl"` is what scrollDown() scrolls to, so it must stay on the scroll
         container rather than the page. -->
    <div
      ref="chatEl"
      class="flex max-h-[60vh] flex-col gap-2.5 overflow-y-auto rounded-card border border-line bg-panel p-3 scroll-thin"
    >
      <p v-if="messages.length === 0" class="py-8 text-center text-sm text-fg-subtle">
        还没有消息。在下面输入，Ctrl/Cmd+Enter 发送。
      </p>
      <div
        v-for="(m, i) in messages"
        :key="i"
        :class="[
          'max-w-[85%] rounded-lg px-3 py-2 text-sm whitespace-pre-wrap break-words',
          m.kind === 'user'
            ? 'ml-auto bg-accent text-accent-fg'
            : m.kind === 'err'
              ? 'border border-bad/30 bg-bad-soft text-bad-fg'
              : 'border border-line bg-bg text-fg',
        ]"
      >
        {{ m.text }}
      </div>
    </div>

    <Card>
      <Textarea v-model="input" :rows="3" placeholder="输入消息，Ctrl+Enter 发送" @keydown="onKey" />
      <div class="mt-2 flex flex-wrap items-center gap-3">
        <Button :disabled="busy" @click="send">
          <svg v-if="busy" class="animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 12a9 9 0 1 1-6.2-8.5" stroke-linecap="round" />
          </svg>
          {{ busy ? '发送中…' : '发送' }}
        </Button>
        <span class="text-xs text-fg-subtle">{{ hint }}</span>
      </div>
      <p class="mt-2 text-xs text-fg-subtle">
        「更换会话」丢弃上下文；「清空显示」只是清屏，<b class="text-fg-muted">不影响会话</b>。
        <span v-if="status">令牌指纹 {{ status.sessionToken.fingerprint ?? '（未配置）' }}。</span>
      </p>
    </Card>
  </div>
</template>
