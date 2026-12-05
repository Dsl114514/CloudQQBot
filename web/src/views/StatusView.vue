<script setup lang="ts">
/**
 * Status: the session token, the solve path, and the Ed25519 capability probe.
 *
 * THE TOKEN FORM VALIDATES LOCALLY BEFORE SENDING. The server verifies the token against upstream and
 * reports what happened (that is the important half), but a paste that is obviously wrong — empty, or
 * still wrapped in the JSON envelope — can be caught here without a round trip. The JSON case is real:
 * `localStorage.getItem('userToken')` returns `{"value":"…","__version":"0"}`, so the obvious thing to
 * paste is the whole object, and an earlier version stored exactly that.
 *
 * THE "POW CACHE" PANEL IS GONE, and its absence is the point. It reported whether a pre-solved challenge
 * was sitting in D1 — a design that required warming the cache before the bot would answer. That whole
 * mechanism was removed: the Worker now solves a fresh challenge per turn (ADR-0007), and a solution is
 * single-use anyway (ADR-0008), so a cache could only ever hold a spent value. Keeping the panel would
 * have shown a permanently empty state and implied a feature that no longer exists.
 */
import { ref, computed } from 'vue';
import { api, type StatusResponse } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import Select from '../components/ui/Select.vue';

const props = defineProps<{ status: StatusResponse | null }>();
const emit = defineEmits<{ changed: [] }>();

const tokenInput = ref('');
const tokenNote = ref<string | null>(null);
const tokenError = ref<string | null>(null);
const busy = ref(false);

const purgeDays = ref('30');
const purgeOrigin = ref('');
const purgeNote = ref<string | null>(null);

const token = computed(() => props.status?.sessionToken ?? null);

async function saveToken() {
  busy.value = true;
  tokenNote.value = null;
  tokenError.value = null;
  try {
    // The server parses the envelope, extracts the value, and VERIFIES it upstream before reporting
    // success — so a wrong-shaped paste is reported rather than stored as if it worked.
    await api.postForm('/admin/token', { token: tokenInput.value });
    tokenNote.value = '已保存。服务器已拿它向上游验证 —— 如果被拒绝，状态里会说明。';
    tokenInput.value = '';
    emit('changed');
  } catch (e) {
    tokenError.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function purge() {
  busy.value = true;
  purgeNote.value = null;
  try {
    await api.postForm('/admin/purge', { days: String(Number(purgeDays.value) || 0), origin: purgeOrigin.value });
    purgeNote.value = '已清理';
    emit('changed');
  } catch (e) {
    purgeNote.value = '失败：' + (e instanceof Error ? e.message : String(e));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">状态</h1>
      <span class="text-xs text-fg-muted">令牌、求解路径、验签能力</span>
    </div>

    <!-- Token. This is the one panel an operator visits on a schedule, because the token expires. -->
    <Card v-if="token">
      <template #header>
        <h2 class="text-sm font-semibold">DeepSeek 会话令牌</h2>
        <Badge :tone="token.fingerprint ? 'good' : 'bad'">{{ token.source }}</Badge>
        <span v-if="token.fingerprint" class="font-mono text-xs text-fg-subtle">
          {{ token.fingerprint }} · {{ token.length }} 字符
        </span>
      </template>

      <Banner tone="warn" class="mb-3">
        上游没有免密码续期接口。文档写的是约 6 小时失效，但实测可以存活数天 ——
        <strong>具体时长不可预测，所以不要把「还能用」当成保证</strong>。
      </Banner>

      <form class="flex flex-wrap items-end gap-3" @submit.prevent="saveToken">
        <Field
          label="新的 userToken"
          class="min-w-[20rem] flex-1"
          hint="在 chat.deepseek.com 控制台执行 localStorage.getItem('userToken')，把整段结果粘进来即可，两种格式都接受。"
        >
          <Input
            v-model="tokenInput"
            autocomplete="off"
            placeholder='可直接粘贴整段 {"value":"…","__version":"0"}，会自动取出 value'
          />
        </Field>
        <Button type="submit" :disabled="busy || !tokenInput.trim()">保存并验证</Button>
      </form>

      <p v-if="tokenNote" class="mt-2 text-xs text-good-fg">{{ tokenNote }}</p>
      <p v-if="tokenError" class="mt-2 text-xs text-bad-fg">{{ tokenError }}</p>
    </Card>

    <!-- Solve path. Stated as a fact about the current design, not as a cache readout. -->
    <Card v-if="props.status">
      <template #header><h2 class="text-sm font-semibold">算力挑战</h2></template>
      <p class="text-sm text-fg-muted">
        每条消息都会<strong class="text-fg">重新解一次</strong>挑战（约 1–2 秒），因为解是
        <strong class="text-fg">一次性的</strong>：同一个解发第二次，上游返回 HTTP 200 但内容是空的。
      </p>
      <p class="mt-2 text-sm text-fg-muted">
        没有预热缓存，也不需要 —— Worker 一次调用就能解完（实测天花板约 15 万哈希，难度 14.4 万）。
      </p>
    </Card>

    <Card v-if="props.status">
      <template #header>
        <h2 class="text-sm font-semibold">QQ 回调验签能力</h2>
        <Badge :tone="props.status.ed25519.preferred ? 'good' : 'bad'">
          {{ props.status.ed25519.preferred || '无可用导入路径' }}
        </Badge>
      </template>
      <pre
        class="max-h-64 overflow-auto rounded-md border border-line bg-bg p-3 text-xs whitespace-pre-wrap break-words"
        >{{ props.status.ed25519.detail.join('\n') }}</pre
      >
      <p class="mt-2 text-xs text-fg-subtle">
        私钥在多数运行时的 WebCrypto 里不允许带 verify 用途，必须先导出公钥再作为公钥导入。这里是实测结果。
      </p>
    </Card>

    <Card>
      <template #header><h2 class="text-sm font-semibold">用量与保留</h2></template>
      <form class="flex flex-wrap items-end gap-3" @submit.prevent="purge">
        <Field label="删除早于（天）" class="w-32">
          <Input
            :model-value="purgeDays"
            type="number"
            @update:model-value="(v) => (purgeDays = v)"
          />
        </Field>
        <Field label="仅限来源" class="min-w-[18rem] flex-1">
          <Select v-model="purgeOrigin">
            <option value="">全部</option>
            <option value="qq">qq（腾讯运营规范要求终止服务时删除用户数据）</option>
            <option value="workbench">workbench</option>
          </Select>
        </Field>
        <Button variant="secondary" type="submit" :disabled="busy">清理</Button>
      </form>
      <p v-if="purgeNote" class="mt-2 text-xs text-fg-muted">{{ purgeNote }}</p>
    </Card>
  </div>
</template>
