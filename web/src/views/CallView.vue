<script setup lang="ts">
/**
 * One call, with both bodies.
 *
 * The bodies are stored as JSON TEXT (that is what D1 holds), so they are pretty-printed here for
 * reading rather than shown as one long line. Pretty-printing can fail on a body that is not JSON —
 * a truncated stream, for instance — and when it does the raw text is shown instead of an error,
 * because the raw text is the diagnostic.
 */
import { ref, onMounted, computed } from 'vue';
import { getCall, fmtTime, type CallLogDetail } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import { thClass, tdClass } from '../components/ui/table-styles';

const props = defineProps<{ id: number }>();
const emit = defineEmits<{ back: [] }>();

const row = ref<CallLogDetail | null>(null);
const error = ref<string | null>(null);

function pretty(text: string | null): string {
  if (!text) return '(空)';
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** A status code is only meaningful with its class: 2xx answered, 4xx refused, 5xx broke. */
const tone = computed(() => {
  const s = row.value?.status ?? 0;
  if (s >= 200 && s < 300) return 'good' as const;
  if (s >= 400 && s < 500) return 'warn' as const;
  if (s >= 500) return 'bad' as const;
  return 'neutral' as const;
});

onMounted(async () => {
  try {
    row.value = await getCall(props.id);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex items-center gap-2">
      <Button variant="ghost" size="sm" @click="emit('back')">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M19 12H5M12 19l-7-7 7-7" />
        </svg>
        回到列表
      </Button>
      <h1 class="text-base font-semibold">调用 #{{ props.id }}</h1>
    </div>

    <Banner v-if="error" tone="bad">{{ error }}</Banner>

    <template v-if="row">
      <Card>
        <template #header>
          <h2 class="text-sm font-semibold">概览</h2>
          <Badge :tone="tone">{{ row.status }}</Badge>
        </template>
        <table class="w-full border-collapse text-sm">
          <tbody>
            <tr>
              <th :class="thClass">时间</th>
              <td :class="tdClass">{{ fmtTime(row.created_at) }}</td>
              <th :class="thClass">来源</th>
              <td :class="tdClass">
                <Badge :tone="row.origin === 'qq' ? 'note' : 'accent'">{{ row.origin }}</Badge>
                <span class="ml-1.5 font-mono text-xs text-fg-muted">{{ row.origin_ref ?? '' }}</span>
              </td>
            </tr>
            <tr>
              <th :class="thClass">模型</th>
              <td :class="tdClass"><code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ row.model }}</code></td>
              <th :class="thClass">延迟</th>
              <td :class="tdClass + ' tabular'">{{ row.latency_ms }} ms</td>
            </tr>
            <tr>
              <th :class="thClass">tokens</th>
              <td :class="tdClass + ' tabular'">{{ row.prompt_tokens ?? '-' }} / {{ row.completion_tokens ?? '-' }}</td>
              <th :class="thClass">状态码</th>
              <td :class="tdClass + ' tabular'">{{ row.status }}</td>
            </tr>
            <tr>
              <th :class="thClass">错误</th>
              <td :class="tdClass" colspan="3">
                <span v-if="row.error" class="text-bad-fg">{{ row.error }}</span>
                <span v-else class="text-fg-subtle">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </Card>

      <Card>
        <template #header><h2 class="text-sm font-semibold">请求体</h2></template>
        <pre
          class="max-h-[28rem] overflow-auto rounded-md border border-line bg-bg p-3 whitespace-pre-wrap break-words text-xs"
          >{{ pretty(row.request_body) }}</pre
        >
      </Card>

      <Card>
        <template #header><h2 class="text-sm font-semibold">响应体</h2></template>
        <pre
          class="max-h-[28rem] overflow-auto rounded-md border border-line bg-bg p-3 whitespace-pre-wrap break-words text-xs"
          >{{ pretty(row.response_body) }}</pre
        >
      </Card>
    </template>
  </div>
</template>
