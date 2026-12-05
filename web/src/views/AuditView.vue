<script setup lang="ts">
/**
 * The audit list.
 *
 * What this view is FOR: answering "which call did X" and "what broke". Bodies are not shown here —
 * a page of 50 rows carrying 50 transcripts would be megabytes — so a row opens the detail view
 * instead. That split is the same one the server-rendered version had, and it is the reason the
 * detail endpoint exists separately.
 *
 * Filtering is server-side. Doing it in the browser would only ever filter the current page, which
 * looks like a filter and is not one.
 */
import { ref, watch, onMounted, computed } from 'vue';
import { listCalls, fmtTime, type CallLogRow } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import Select from '../components/ui/Select.vue';
import { thClass, tdClass, tdNum, thNum, rowHover } from '../components/ui/table-styles';
import { buttonVariants } from '../components/ui/button';

const props = defineProps<{ query: URLSearchParams }>();
const emit = defineEmits<{ open: [id: number] }>();

const rows = ref<CallLogRow[]>([]);
const total = ref(0);
const offset = ref(0);
const limit = 50;
const loading = ref(false);
const error = ref<string | null>(null);

const origin = ref(props.query.get('origin') ?? '');
const status = ref(props.query.get('status') ?? '');
const search = ref(props.query.get('search') ?? '');

async function load() {
  loading.value = true;
  error.value = null;
  try {
    const res = await listCalls({
      origin: origin.value || undefined,
      status: status.value || undefined,
      search: search.value || undefined,
      offset: offset.value,
      limit,
    });
    rows.value = res.rows;
    total.value = res.total;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

/** Reset to the first page whenever the filter changes, or the offset would point past the results. */
function applyFilters() {
  offset.value = 0;
  void load();
}

/**
 * A download URL carrying the active filters.
 *
 * Deliberately not a `fetch`: the server answers with `content-disposition: attachment`, so letting the
 * browser navigate to it produces a normal file download with its own progress and save dialog. Fetching
 * and then synthesising a download would reimplement that, worse.
 */
function exportUrl(format: 'json' | 'csv'): string {
  const q = new URLSearchParams({ format });
  if (origin.value) q.set('origin', origin.value);
  if (status.value) q.set('status', status.value);
  return `/admin/api/export/calls?${q.toString()}`;
}

function go(next: number) {
  offset.value = Math.max(0, next);
  void load();
}

/** Status code → tone. A bare number does not say whether it answered, refused, or broke. */
function tone(s: number): 'good' | 'warn' | 'bad' | 'neutral' {
  if (s >= 200 && s < 300) return 'good';
  if (s >= 400 && s < 500) return 'warn';
  if (s >= 500) return 'bad';
  return 'neutral';
}

const rangeLabel = computed(() =>
  total.value === 0 ? '0' : `${offset.value + 1}–${Math.min(offset.value + limit, total.value)}`,
);

// React to a hash change from the shell (e.g. a back-navigation with different filters).
watch(
  () => props.query.toString(),
  (qs) => {
    const q = new URLSearchParams(qs);
    origin.value = q.get('origin') ?? '';
    status.value = q.get('status') ?? '';
    search.value = q.get('search') ?? '';
    offset.value = 0;
    void load();
  },
);

onMounted(load);
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">审计台</h1>
      <span class="text-xs text-fg-muted">共 {{ total }} 条</span>
    </div>

    <Card>
      <template #header>
        <h2 class="text-sm font-semibold">筛选</h2>
        <span class="text-xs text-fg-subtle">在服务端执行，不是只筛当前页</span>
      </template>
      <form class="flex flex-wrap items-end gap-3" @submit.prevent="applyFilters">
        <Field label="来源" class="w-36">
          <Select v-model="origin">
            <option value="">全部</option>
            <option value="qq">qq</option>
            <option value="workbench">workbench</option>
          </Select>
        </Field>
        <Field label="状态码" class="w-28">
          <Input v-model="status" placeholder="200" />
        </Field>
        <Field label="正文搜索" class="min-w-[16rem] flex-1">
          <Input v-model="search" placeholder="在请求/响应正文里找" />
        </Field>
        <div class="flex gap-2">
          <Button type="submit">筛选</Button>
          <Button
            variant="secondary"
            @click="
              origin = '';
              status = '';
              search = '';
              applyFilters();
            "
            >重置</Button
          >
        </div>
      </form>
    </Card>

    <Card :padded="false">
      <template #header>
        <h2 class="text-sm font-semibold">调用记录</h2>
        <span class="text-xs text-fg-subtle">显示第 {{ rangeLabel }} 条</span>
        <div class="ml-auto flex items-center gap-1.5">
          <!-- Plain links, not fetch: the response is a download (`content-disposition: attachment`), and
               navigating to it lets the browser handle the file exactly as it would any other download.
               They carry the current filters, so "export" means "export what I am looking at". -->
          <a :href="exportUrl('json')" :class="buttonVariants({ variant: 'secondary', size: 'sm' })">导出 JSON</a>
          <a :href="exportUrl('csv')" :class="buttonVariants({ variant: 'secondary', size: 'sm' })">导出 CSV</a>
        </div>
      </template>

      <div v-if="error" class="p-4"><Banner tone="bad">{{ error }}</Banner></div>
      <p v-if="loading" class="px-4 py-6 text-sm text-fg-muted">加载中…</p>

      <table v-if="rows.length > 0" class="w-full border-collapse text-sm">
        <thead>
          <tr>
            <th :class="thNum">#</th>
            <th :class="thClass">时间</th>
            <th :class="thClass">来源</th>
            <th :class="thClass">引用</th>
            <th :class="thClass">模型</th>
            <th :class="thNum">延迟</th>
            <th :class="thNum">tok</th>
            <th :class="thClass">状态</th>
            <th :class="thClass">错误</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="r in rows" :key="r.id" :class="rowHover">
            <td :class="tdNum">
              <button
                type="button"
                class="font-medium text-accent underline-offset-2 hover:underline"
                @click="emit('open', r.id)"
              >
                {{ r.id }}
              </button>
            </td>
            <td :class="tdClass + ' whitespace-nowrap text-fg-muted'">{{ fmtTime(r.created_at) }}</td>
            <td :class="tdClass">
              <Badge :tone="r.origin === 'qq' ? 'note' : 'accent'">{{ r.origin }}</Badge>
            </td>
            <td :class="tdClass + ' max-w-[10rem] truncate font-mono text-xs text-fg-muted'">
              {{ r.origin_ref ?? '' }}
            </td>
            <td :class="tdClass + ' whitespace-nowrap text-xs'">{{ r.model }}</td>
            <td :class="tdNum">{{ r.latency_ms }} ms</td>
            <td :class="tdNum + ' text-fg-muted'">{{ r.prompt_tokens ?? '' }}/{{ r.completion_tokens ?? '' }}</td>
            <td :class="tdClass"><Badge :tone="tone(r.status)">{{ r.status }}</Badge></td>
            <td :class="tdClass + ' max-w-[18rem] truncate text-xs text-fg-muted'">
              {{ (r.error ?? '').slice(0, 60) }}
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="!loading" class="px-4 py-10 text-center text-sm text-fg-subtle">没有匹配的记录</p>

      <template #footer>
        <div class="flex items-center gap-2">
          <Button v-if="offset > 0" variant="secondary" size="sm" @click="go(offset - limit)">上一页</Button>
          <Button v-if="offset + limit < total" variant="secondary" size="sm" @click="go(offset + limit)">
            下一页
          </Button>
          <span class="ml-auto text-xs text-fg-subtle">
            导出会带上当前筛选条件（上限 5 万条）。CSV 正文做了正确的引号转义 —— 那是任意文本，含逗号和换行。
          </span>
        </div>
      </template>
    </Card>
  </div>
</template>
