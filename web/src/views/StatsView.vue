<script setup lang="ts">
/**
 * Usage statistics.
 *
 * NO CHART LIBRARY. Two charts are needed — a bar chart over days and a small list of breakdowns — and a
 * library would add more bytes than the entire console for that. Inline SVG with computed coordinates is
 * about forty lines and has no dependency to keep updated.
 *
 * The bar heights are computed against the window's own maximum rather than a fixed scale, so a quiet week
 * is still legible instead of reading as an empty chart. The absolute numbers are printed with them.
 */
import { ref, computed, onMounted } from 'vue';
import { getStats, type StatsResponse } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Select from '../components/ui/Select.vue';
import { tdClass, tdNum, rowHover } from '../components/ui/table-styles';

const data = ref<StatsResponse | null>(null);
const days = ref('30');
const error = ref<string | null>(null);
const loading = ref(false);

async function load() {
  loading.value = true;
  error.value = null;
  try {
    data.value = await getStats(Number(days.value) || 30);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

/** The tallest bar, used as the scale. Never zero, so an empty window does not divide by zero. */
const peak = computed(() => Math.max(1, ...(data.value?.days ?? []).map((d) => d.total)));

const fmtNum = (n: number): string => n.toLocaleString('en-US');

/** A day label shortened to `MM-DD`, since the year is the same across the window. */
const shortDay = (day: string): string => day.slice(5);

function statusTone(s: number): 'good' | 'warn' | 'bad' {
  return s >= 500 ? 'bad' : s >= 400 ? 'warn' : 'good';
}

/** The headline numbers, as one list so the row stays aligned regardless of how wide the values get. */
const headline = computed(() => {
  const d = data.value;
  if (!d) return [];
  return [
    { label: '调用总数', value: fmtNum(d.total) },
    { label: '延迟 P50', value: `${fmtNum(d.latency.p50)} ms` },
    { label: '延迟 P95', value: `${fmtNum(d.latency.p95)} ms` },
    { label: '最慢', value: `${fmtNum(d.latency.max)} ms` },
    { label: 'tokens 输入/输出', value: `${fmtNum(d.tokens.prompt)} / ${fmtNum(d.tokens.completion)}` },
  ];
});

onMounted(load);
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">用量统计</h1>
      <span class="text-xs text-fg-muted">按本地日分桶</span>
    </div>

    <Card>
      <form class="flex flex-wrap items-end gap-3" @submit.prevent="load">
        <Field label="统计范围" class="w-40">
          <Select v-model="days">
            <option value="7">最近 7 天</option>
            <option value="30">最近 30 天</option>
            <option value="90">最近 90 天</option>
            <option value="365">最近 365 天</option>
          </Select>
        </Field>
        <Button type="submit">刷新</Button>
        <span v-if="loading" class="pb-2 text-xs text-fg-subtle">加载中…</span>
      </form>
    </Card>

    <Banner v-if="error" tone="bad">{{ error }}</Banner>

    <template v-if="data">
      <!-- Headline numbers. Each is a labelled figure, so the row reads as a summary rather than a wall. -->
      <Card>
        <template #header><h2 class="text-sm font-semibold">总览</h2></template>
        <dl class="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-5">
          <div v-for="h in headline" :key="h.label">
            <dt class="text-xs text-fg-muted">{{ h.label }}</dt>
            <dd class="mt-0.5 text-xl font-semibold tabular">{{ h.value }}</dd>
          </div>
        </dl>
        <p class="mt-3 text-xs text-fg-subtle">
          统计窗口：{{ new Date(data.from).toLocaleString('zh-CN') }} 起。按<strong class="text-fg-muted">本地日</strong>分桶，不是 UTC。
        </p>
      </Card>

      <Card>
        <template #header>
          <h2 class="text-sm font-semibold">每天的调用量</h2>
          <Badge tone="neutral">{{ data.days.length }} 天</Badge>
        </template>

        <p v-if="data.days.length === 0" class="text-sm text-fg-subtle">这个范围内没有记录。</p>
        <svg
          v-else
          :viewBox="`0 0 ${Math.max(data.days.length * 22, 200)} 130`"
          class="h-[150px] w-full text-fg"
          preserveAspectRatio="none"
        >
          <!-- Baseline, so a zero-height bar still reads as "zero" rather than "missing". -->
          <line
            :x1="0"
            :y1="110"
            :x2="Math.max(data.days.length * 22, 200)"
            :y2="110"
            stroke="currentColor"
            stroke-opacity="0.2"
          />
          <g v-for="(d, i) in data.days" :key="d.day">
            <rect
              :x="i * 22 + 3"
              :y="110 - (d.total / peak) * 100"
              width="16"
              :height="Math.max((d.total / peak) * 100, d.total > 0 ? 2 : 0)"
              fill="var(--accent)"
              fill-opacity="0.8"
              rx="1"
            >
              <title>{{ d.day }}：{{ d.total }} 次{{ d.errors ? `，${d.errors} 次失败` : '' }}</title>
            </rect>
            <!-- Failures stacked in red on top, so a bad day is visible without reading the numbers. -->
            <rect
              v-if="d.errors > 0"
              :x="i * 22 + 3"
              :y="110 - (d.total / peak) * 100"
              width="16"
              :height="Math.max((d.errors / peak) * 100, 2)"
              fill="var(--bad)"
              fill-opacity="0.9"
              rx="1"
            >
              <title>{{ d.day }}：{{ d.errors }} 次失败</title>
            </rect>
            <text :x="i * 22 + 11" :y="124" font-size="8" text-anchor="middle" fill="currentColor" fill-opacity="0.55">
              {{ shortDay(d.day) }}
            </text>
          </g>
        </svg>
        <p class="mt-2 text-xs text-fg-subtle">
          <span class="mr-3 inline-flex items-center gap-1"
            ><span class="inline-block size-2.5 rounded-sm bg-accent"></span>总调用</span
          >
          <span class="inline-flex items-center gap-1"
            ><span class="inline-block size-2.5 rounded-sm bg-bad"></span>其中状态码 ≥ 400</span
          >
          <span class="ml-2">鼠标悬停看具体数字。</span>
        </p>
      </Card>

      <div class="grid gap-4 lg:grid-cols-3">
        <Card :padded="false">
          <template #header><h2 class="text-sm font-semibold">按来源</h2></template>
          <table class="w-full border-collapse text-sm">
            <tbody>
              <tr v-for="o in data.byOrigin" :key="o.origin" :class="rowHover">
                <td :class="tdClass">
                  <Badge :tone="o.origin === 'qq' ? 'note' : 'accent'">{{ o.origin }}</Badge>
                </td>
                <td :class="tdNum">{{ fmtNum(o.n) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="data.byOrigin.length === 0" class="px-4 py-6 text-center text-xs text-fg-subtle">无数据</p>
        </Card>

        <Card :padded="false">
          <template #header><h2 class="text-sm font-semibold">按状态码</h2></template>
          <table class="w-full border-collapse text-sm">
            <tbody>
              <tr v-for="s in data.byStatus" :key="s.status" :class="rowHover">
                <td :class="tdClass"><Badge :tone="statusTone(s.status)">{{ s.status }}</Badge></td>
                <td :class="tdNum">{{ fmtNum(s.n) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="data.byStatus.length === 0" class="px-4 py-6 text-center text-xs text-fg-subtle">无数据</p>
        </Card>

        <Card :padded="false">
          <template #header><h2 class="text-sm font-semibold">最活跃</h2></template>
          <table class="w-full border-collapse text-sm">
            <tbody>
              <tr v-for="u in data.topUsers" :key="u.ref" :class="rowHover">
                <td :class="tdClass">
                  <code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ u.ref.slice(0, 16) }}</code>
                </td>
                <td :class="tdNum">{{ fmtNum(u.n) }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="data.topUsers.length === 0" class="px-4 py-6 text-center text-xs text-fg-subtle">无数据</p>
        </Card>
      </div>
    </template>
  </div>
</template>
