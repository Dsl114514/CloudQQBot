<script setup lang="ts">
/**
 * Conversations read as conversations.
 *
 * This view existed in the server-rendered console and was lost in the Vue rewrite — it is being restored,
 * not invented. The distinction it makes is still the point:
 *
 *   AUDIT (the other view) is per CALL: one row, raw JSON bodies, which answers "what exactly was sent".
 *   HISTORY (this view) is per CONVERSATION: turns in order, extracted, which answers "what has this group
 *   been talking about".
 *
 * The extraction happens SERVER-side (see apiHistory in src/admin/api.ts) because a page of turns would
 * otherwise ship megabytes of raw bodies for the browser to sift — and the same parsing would then have to
 * exist twice. The raw bodies stay one click away, so this view is a lens and not a replacement.
 */
import { ref, onMounted } from 'vue';
import { getHistory, fmtTime, type HistoryResponse, type HistoryTurn } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import Select from '../components/ui/Select.vue';

const emit = defineEmits<{ open: [id: number] }>();

const data = ref<HistoryResponse | null>(null);
const error = ref<string | null>(null);
const loading = ref(false);
const scope = ref('');
const limit = ref(50);

async function load() {
  loading.value = true;
  error.value = null;
  try {
    data.value = await getHistory(scope.value, limit.value);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

/** The kind badge, so a scheduled send is not mistaken for a reply to something. */
function kindLabel(kind: HistoryTurn['kind']): string | null {
  if (kind === 'task') return '定时任务';
  if (kind === 'interjection') return '主动发言';
  if (kind === 'command') return '指令';
  return null;
}

function scopeLabel(id: string): string {
  // Openids in one group often share a long prefix, so both ends are kept to stay distinguishable.
  return id.length > 16 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

function tone(s: number): 'good' | 'warn' | 'bad' | 'neutral' {
  if (s >= 200 && s < 300) return 'good';
  if (s >= 400 && s < 500) return 'warn';
  if (s >= 500) return 'bad';
  return 'neutral';
}

onMounted(load);
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">对话历史</h1>
      <span class="text-xs text-fg-muted">按「一段对话」读，不是按「一次调用」</span>
    </div>

    <Card>
      <p class="mb-3 text-sm text-fg-muted">
        把每次调用的请求与响应正文<strong class="text-fg">提取成可读的对话</strong>。审计台是按「一次调用」看原始 JSON，这一页是按「一段对话」看内容。
      </p>
      <form class="flex flex-wrap items-end gap-3" @submit.prevent="load">
        <Field label="范围" class="min-w-[20rem] flex-1">
          <Select v-model="scope">
            <option value="">全部（最近 {{ limit }} 条）</option>
            <option v-for="s in data?.scopes ?? []" :key="s.id" :value="s.id">
              {{ scopeLabel(s.id) }} · {{ s.n }} 条
            </option>
          </Select>
        </Field>
        <Field label="条数" class="w-24">
          <Input
            :model-value="String(limit)"
            type="number"
            @update:model-value="(v) => (limit = Math.max(1, Math.min(200, Number(v) || 1)))"
          />
        </Field>
        <Button type="submit">查看</Button>
      </form>
    </Card>

    <Banner v-if="error" tone="bad">{{ error }}</Banner>

    <Card>
      <template #header>
        <h2 class="text-sm font-semibold">{{ scope ? `与 ${scopeLabel(scope)} 的对话` : '最近的对话' }}</h2>
        <Badge tone="neutral">{{ data?.turns.length ?? 0 }} 轮</Badge>
      </template>

      <p v-if="loading" class="text-sm text-fg-muted">加载中…</p>
      <p v-else-if="!data || data.turns.length === 0" class="text-sm text-fg-subtle">没有记录。</p>

      <div class="flex flex-col gap-4">
        <article
          v-for="t in data?.turns ?? []"
          :key="t.id"
          class="rounded-md border-l-2 border-line-strong bg-bg/40 py-2 pl-3"
        >
          <div class="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
            <span class="font-mono">#{{ t.id }}</span>
            <span>{{ fmtTime(t.createdAt) }}</span>
            <Badge :tone="tone(t.status)">{{ t.status }}</Badge>
            <span class="tabular">{{ t.latencyMs }}ms</span>
            <Badge v-if="kindLabel(t.kind)" tone="note">{{ kindLabel(t.kind) }}</Badge>
            <Badge v-if="t.stage && t.stage !== 'stored-thread'" tone="warn">{{ t.stage }}</Badge>
          </div>

          <div class="mt-1.5 text-sm">
            <span class="font-semibold text-fg-muted">{{ t.kind === 'task' ? '定时' : '用户' }}</span>
            <span class="text-fg">：{{ t.user.slice(0, 600) }}</span>
          </div>

          <div v-if="t.reply" class="mt-1 text-sm whitespace-pre-wrap">
            <span class="font-semibold text-fg-muted">机器人</span>
            <span class="text-fg">：{{ t.reply.slice(0, 1200) }}</span>
          </div>
          <div v-else class="mt-1 text-sm text-fg-subtle">
            <span class="font-semibold">机器人</span>：（没有回复）{{ t.error ? ` · ${t.error}` : '' }}
          </div>

          <div class="mt-1">
            <Button variant="link" size="sm" class="px-0 text-xs" @click="emit('open', t.id)">
              查看原始请求/响应
            </Button>
          </div>
        </article>
      </div>
    </Card>
  </div>
</template>
