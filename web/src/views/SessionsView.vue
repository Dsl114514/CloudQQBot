<script setup lang="ts">
/**
 * Conversations: who has a thread, whether it is live, and the two actions on it.
 *
 * THE ACTIONS ARE NOT SYMMETRIC and the labels say so:
 *   - 保留 (keep) pins the thread so the daily reset stops applying to it;
 *   - 更换会话 (new session) discards the context entirely.
 *
 * They are easy to confuse — both "do something to the session" — so each carries a hint naming the
 * consequence rather than the mechanism.
 */
import { ref, onMounted, computed } from 'vue';
import { api, listSessions, type SessionsResponse } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import { thClass, tdClass, tdNum, rowHover } from '../components/ui/table-styles';

const emit = defineEmits<{ changed: [] }>();

const data = ref<SessionsResponse | null>(null);
const error = ref<string | null>(null);
const note = ref<string | null>(null);
const busy = ref<string | null>(null);

async function load() {
  try {
    data.value = await listSessions();
    error.value = null;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

async function togglePin(id: string, pinned: boolean) {
  busy.value = id;
  try {
    await api.postForm('/admin/qq/pin-session', { id, pinned: String(pinned) });
    note.value = pinned ? `已保留 ${id}` : `已取消保留 ${id}`;
    await load();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = null;
  }
}

async function reset(id: string) {
  if (!confirm(`更换会话：${id}\n当前上下文会被丢弃，下一条消息从空白开始。继续？`)) return;
  busy.value = id;
  try {
    await api.postForm('/admin/qq/reset-session', { id, back: '/admin/qq' });
    note.value = `已为 ${id} 开新会话`;
    await load();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = null;
  }
}

async function purgeLegacy() {
  busy.value = 'legacy';
  try {
    await api.post('/admin/qq/purge-legacy');
    note.value = '已清理旧格式会话';
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = null;
  }
}

/** How long since the thread was last used, so staleness is visible without reading dates. */
function since(ms: number): string {
  if (!ms) return '—';
  const d = Date.now() - ms;
  if (d < 60_000) return '刚刚';
  if (d < 3_600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)} 小时前`;
  return `${Math.floor(d / 86_400_000)} 天前`;
}

const hasLegacy = computed(() => Boolean(data.value?.rows.some((s) => s.channel === 'legacy')));

onMounted(load);
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">会话</h1>
      <span class="text-xs text-fg-muted">每人每天一个，按渠道分开</span>
    </div>

    <Banner v-if="error" tone="bad">{{ error }}</Banner>
    <Banner v-if="note" tone="good">{{ note }}</Banner>

    <Card>
      <p class="text-sm text-fg-muted">
        每人每天一个会话，<b class="text-fg">按渠道分开</b>（单聊和群聊是两条独立线程）。跨天自动重置 —— 但被<b class="text-fg">保留</b>的会话不会。
      </p>
      <dl v-if="data" class="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 text-sm">
        <div class="flex items-baseline gap-2">
          <dt class="text-fg-muted">今天</dt>
          <dd class="font-medium">{{ data.day }} <span class="text-xs text-fg-subtle">（{{ data.timeZone }}）</span></dd>
        </div>
        <div class="flex items-baseline gap-2">
          <dt class="text-fg-muted">用户</dt>
          <dd>
            共 {{ data.stats.users }} 个，其中今天活跃 <strong class="text-fg">{{ data.stats.today }}</strong> 个
          </dd>
        </div>
      </dl>
    </Card>

    <Card :padded="false">
      <template #header>
        <h2 class="text-sm font-semibold">会话列表</h2>
        <Badge tone="neutral">{{ data?.rows.length ?? 0 }}</Badge>
      </template>

      <p v-if="data && data.rows.length === 0" class="px-4 py-10 text-center text-sm text-fg-subtle">
        还没有任何会话。
      </p>

      <table v-if="data && data.rows.length > 0" class="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th :class="thClass">渠道</th>
            <th :class="thClass">用户 / 标识</th>
            <th :class="thClass">状态</th>
            <th :class="thClass">会话</th>
            <th :class="thNum">上一条</th>
            <th :class="thClass">最后活动</th>
            <th :class="thClass"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in data.rows" :key="s.id" :class="rowHover">
            <td :class="tdClass">
              <div class="flex flex-wrap gap-1">
                <Badge :tone="s.channel === 'legacy' ? 'bad' : 'note'">{{ s.channel }}</Badge>
                <Badge v-if="s.pinned" tone="good">已保留</Badge>
              </div>
            </td>
            <td :class="tdClass"><code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ s.id }}</code></td>
            <td :class="tdClass">
              <Badge v-if="s.pinned" tone="good">永久保留</Badge>
              <Badge v-else-if="s.current" tone="good">今天</Badge>
              <Badge v-else tone="warn">已过期</Badge>
            </td>
            <td :class="tdClass + ' font-mono text-xs text-fg-muted'">
              {{ s.sessionId ? s.sessionId.slice(0, 8) + '…' : '（记录损坏）' }}
            </td>
            <td :class="tdNum + ' text-fg-muted'">{{ s.lastMessageId ?? '—' }}</td>
            <td :class="tdClass + ' whitespace-nowrap text-fg-muted'">{{ since(s.updatedAt) }}</td>
            <td :class="tdClass + ' whitespace-nowrap'">
              <div class="flex gap-1.5">
                <Button variant="secondary" size="sm" :disabled="busy === s.id" @click="togglePin(s.id, !s.pinned)">
                  {{ s.pinned ? '取消保留' : '保留' }}
                </Button>
                <Button variant="ghost" size="sm" :disabled="busy === s.id" @click="reset(s.id)">更换会话</Button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <template #footer>
        <p class="text-xs text-fg-subtle">
          <b class="text-fg-muted">保留</b>：这个会话不再每日重置，适合长期项目。<b class="text-fg-muted">更换会话</b>：丢弃上下文，从空白开始。
        </p>
        <div v-if="hasLegacy" class="mt-3 flex flex-wrap items-center gap-2">
          <Badge tone="bad">legacy</Badge>
          <span class="text-xs text-fg-muted">
            是渠道隔离修复之前存下的记录，可能混着两种对话，因此不会被继续使用。
          </span>
          <Button variant="secondary" size="sm" :disabled="busy === 'legacy'" @click="purgeLegacy">
            清理旧格式会话
          </Button>
        </div>
      </template>
    </Card>
  </div>
</template>
