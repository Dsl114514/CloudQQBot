<script setup lang="ts">
/**
 * QQ connection: identity, environment, groups, and scheduled interjections.
 *
 * THE GROUP PICKER IS THE POINT of this view's design. An earlier version asked the operator to paste a
 * `group_openid`, while the session list displayed the INTERNAL session identifier
 * (`group:<group>:<member>`) — so the value that got pasted never matched any event, the config saved
 * successfully, and the feature silently never fired. See ADR-0015.
 *
 * So the group is a DROPDOWN of groups discovered from real events, and there is no free-text field to get
 * wrong. The server refuses an unknown id too, but the client should not be able to produce one.
 */
import { ref, computed } from 'vue';
import { api, fmtTime, type StatusResponse } from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import Select from '../components/ui/Select.vue';
import { thClass, tdClass, tdNum, rowHover } from '../components/ui/table-styles';

const props = defineProps<{ status: StatusResponse | null }>();
const emit = defineEmits<{ changed: [] }>();

const note = ref<string | null>(null);
const error = ref<string | null>(null);
const busy = ref(false);
/** Separate from `busy`: the credentials form and the interjection form are independent. */
const credBusy = ref(false);

/**
 * The webhook URL, built from the page's own origin.
 *
 * `location` must be captured here rather than written in the template. Vue templates resolve names
 * against the COMPONENT INSTANCE only, never against globals — so `{{ location.origin }}` in markup is an
 * undefined property and reading it THROWS, which blanks the whole view with no visible error. That is
 * exactly how this page presented: clicking QQ 接入 showed nothing.
 */
const webhookUrl = `${location.origin}/qq/webhook`;

const form = ref({
  group: '',
  perDay: 1,
  mode: 'random' as 'random' | 'fixed',
  at: '',
  text: '',
  enabled: true,
});

const groups = computed(() => props.status?.groups ?? []);
const interjections = computed(() => props.status?.interjections ?? []);
const validIds = computed(() => new Set(groups.value.map((g) => g.openid)));

const qq = computed(() => props.status?.qq ?? null);

/**
 * The identity payload, flattened here.
 *
 * TEMPLATES CANNOT HOLD A TYPE ASSERTION. The old markup read `(qq.identity.body as any).username`, which
 * is not valid template syntax — and the failure mode is a compile error at build time, not a runtime one,
 * so it is at least loud. The fields are extracted here instead, which also gives them types.
 */
const identity = computed(() => {
  const body = props.status?.qq?.identity?.body as Record<string, unknown> | undefined;
  return {
    connected: props.status?.qq?.identity?.status === 200,
    username: typeof body?.username === 'string' ? body.username : null,
    uin: typeof body?.robot_uin === 'string' ? body.robot_uin : null,
  };
});

async function save() {
  busy.value = true;
  note.value = null;
  error.value = null;
  try {
    await api.postForm('/admin/qq/interject', {
      group: form.value.group,
      perDay: String(form.value.perDay),
      mode: form.value.mode,
      at: form.value.at,
      text: form.value.text,
      ...(form.value.enabled ? { enabled: 'on' } : {}),
    });
    note.value = '已保存';
    emit('changed');
  } catch (e) {
    // The server rejects an unknown group id with an explanation; showing it is the whole point of
    // validating server-side rather than trusting this form.
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function fireNow(group: string) {
  busy.value = true;
  note.value = null;
  error.value = null;
  try {
    await api.postForm('/admin/qq/interject-test', { group });
    note.value = `已向 ${group.slice(0, 12)}… 发送一条测试消息`;
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function clear(group: string) {
  if (!confirm(`清除 ${group} 的发牢骚配置？`)) return;
  busy.value = true;
  try {
    await api.postForm('/admin/qq/interject-clear', { group });
    note.value = '已清除';
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

/* ── credentials ──────────────────────────────────────────────────────────
 *
 * The AppSecret is never sent back to the browser, so the field starts blank and BLANK MEANS UNCHANGED.
 * That is why saving with only the AppID filled in does not erase the secret.
 */
const credForm = ref({ appId: '', appSecret: '' });

async function saveCredentials() {
  credBusy.value = true;
  note.value = null;
  error.value = null;
  try {
    const r = (await api.postForm('/admin/qq/credentials', {
      appId: credForm.value.appId,
      appSecret: credForm.value.appSecret,
    })) as { ok: boolean; detail: string };
    note.value = r.detail;
    credForm.value = { appId: '', appSecret: '' };
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    credBusy.value = false;
  }
}

async function clearCredentials() {
  if (!confirm('清除控制台里保存的 QQ 凭据？如果配过 Worker secret，会回退到它。')) return;
  credBusy.value = true;
  try {
    const r = (await api.postForm('/admin/qq/credentials', { clear: 'on' })) as { ok: boolean; detail: string };
    note.value = r.detail;
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    credBusy.value = false;
  }
}

/** Flags a stored group id that has never appeared in a real event. */
function isUnknown(group: string): boolean {
  return !validIds.value.has(group);
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">QQ 接入</h1>
      <span class="text-xs text-fg-muted">身份、环境、群、主动发言</span>
    </div>

    <Banner v-if="error" tone="bad">{{ error }}</Banner>
    <Banner v-if="note" tone="good">{{ note }}</Banner>

    <Card>
      <template #header>
        <h2 class="text-sm font-semibold">机器人身份</h2>
        <Badge v-if="qq" :tone="identity.connected ? 'good' : 'bad'">
          {{ identity.connected ? '已连接' : '无法连接' }}
        </Badge>
        <Badge v-if="qq" :tone="qq.sandbox ? 'warn' : 'good'">{{ qq.sandbox ? '沙箱' : '正式' }}</Badge>
      </template>

      <template v-if="qq">
        <p v-if="identity.connected" class="text-sm">
          <strong class="text-fg">{{ identity.username }}</strong>
          <span v-if="identity.uin" class="text-fg-muted">
            · QQ 号 <code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ identity.uin }}</code>
          </span>
        </p>
        <p v-else class="text-sm text-bad-fg">{{ qq.error ?? '未知错误' }}</p>

        <dl class="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
          <dt class="text-fg-muted">AppID</dt>
          <dd><code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ qq.appId ?? '（未配置）' }}</code></dd>
          <dt class="text-fg-muted">API 主机</dt>
          <dd><code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ qq.apiHost }}</code></dd>
          <dt class="text-fg-muted">回调地址</dt>
          <dd><code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ webhookUrl }}</code></dd>
        </dl>

        <div v-if="qq.shareUrl" class="mt-3">
          <a :href="qq.shareUrl" target="_blank" rel="noopener">
            <Button type="button">打开机器人资料卡（在 QQ 里添加）</Button>
          </a>
          <p class="mt-1.5 text-xs text-fg-subtle">用<strong class="text-fg-muted">手机 QQ</strong>打开。电脑版对资料卡的支持不完整。</p>
        </div>
      </template>
      <p v-else class="text-sm text-fg-subtle">加载中…</p>
    </Card>

    <Card>
      <template #header>
        <h2 class="text-sm font-semibold">机器人凭据</h2>
        <Badge v-if="qq" :tone="qq.sources.appId === 'missing' ? 'bad' : 'good'">
          AppID {{ qq.sources.appId === 'console' ? '控制台' : qq.sources.appId === 'secret' ? 'Secret' : '未配置' }}
        </Badge>
        <Badge v-if="qq" :tone="qq.sources.appSecret === 'missing' ? 'bad' : 'good'">
          AppSecret {{ qq.sources.appSecret === 'console' ? '控制台' : qq.sources.appSecret === 'secret' ? 'Secret' : '未配置' }}
        </Badge>
      </template>

      <p class="mb-3 text-sm text-fg-muted">
        在 QQ 开放平台「开发设置」里拿到这两个值填进来，<b class="text-fg">不用命令行</b>。
        保存后立刻生效，不需要重新部署。
      </p>

      <!-- The first question in every "no reply" report: has QQ ever called us? -->
      <Banner v-if="qq && !qq.lastWebhookAt" tone="bad" class="mb-3">
        <b>还没有收到过任何 QQ 回调。</b>
        这不是验证失败，是 QQ 根本没打到这里 —— 最常见的原因是 QQ 开放平台的「回调配置」里没填这个地址，
        或填成了别的部署。回调地址应该是
        <code class="rounded bg-bg/60 px-1 py-0.5 text-[11px]">{{ webhookUrl }}</code>。
      </Banner>
      <Banner v-else-if="qq" tone="good" class="mb-3">
        最近一次收到 QQ 回调：{{ fmtTime(qq.lastWebhookAt) }}
        <span class="text-xs text-fg-subtle">
          · 如果机器人仍不回复，看审计台里来源 qq 的记录，失败原因在那里。
        </span>
      </Banner>

      <form class="flex flex-wrap items-end gap-3" @submit.prevent="saveCredentials">
        <Field label="AppID（纯数字）" class="w-52">
          <Input v-model="credForm.appId" placeholder="留空 = 不改" />
        </Field>
        <Field label="AppSecret" class="min-w-[18rem] flex-1" hint="出于安全考虑不会回显，留空表示不修改。">
          <Input v-model="credForm.appSecret" type="password" autocomplete="off" placeholder="留空 = 不改" />
        </Field>
        <Button type="submit" :disabled="credBusy">保存凭据</Button>
        <Button variant="ghost" type="button" :disabled="credBusy" @click="clearCredentials">清除</Button>
      </form>

      <p class="mt-2 text-xs text-fg-subtle">
        存在 D1 的 <code class="rounded bg-panel-2 px-1 py-0.5">app_state</code> 里，优先于 Worker secret。
        <b class="text-fg-muted">AppSecret 用来做回调验签</b> —— 如果它与 QQ 控制台里的不一致，回调会返回 401。
      </p>
    </Card>

    <Card :padded="false">
      <template #header>
        <h2 class="text-sm font-semibold">发牢骚（定时主动发言）</h2>
        <Badge tone="neutral">{{ interjections.length }}</Badge>
      </template>

      <div class="px-4 pt-3">
        <p class="text-sm text-fg-muted">机器人<b class="text-fg">自己找时机</b>在群里说一句，不需要有人 @ 它。</p>
        <dl class="mt-2 grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[auto_1fr]">
          <dt class="text-fg-muted">触发方式</dt>
          <dd class="text-fg">
            <b>随机时间</b> —— 每天抽一个时间点（不是「每次请求掷骰子」，那样几乎立刻发）<br />
            <b>固定时间</b> —— 每天在指定时刻发
          </dd>
          <dt class="text-fg-muted">内容来源</dt>
          <dd class="text-fg">留空 → 模型<b>读取群友最近的聊天</b>接一句；填了 → 直接发这段固定内容</dd>
        </dl>
      </div>

      <table v-if="interjections.length > 0" class="mt-3 w-full border-collapse text-sm">
        <thead>
          <tr>
            <th :class="thClass">群</th>
            <th :class="thClass">状态</th>
            <th :class="thNum">今日</th>
            <th :class="thClass">下次</th>
            <th :class="thClass">内容</th>
            <th :class="thClass"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="g in interjections" :key="g.group" :class="rowHover">
            <td :class="tdClass">
              <code class="rounded bg-panel-2 px-1.5 py-0.5 text-xs">{{ g.group.slice(0, 12) }}…</code>
              <Badge v-if="isUnknown(g.group)" tone="bad" class="ml-1.5">无效</Badge>
            </td>
            <td :class="tdClass">
              <div class="flex flex-wrap gap-1">
                <Badge :tone="g.config.enabled ? 'good' : 'warn'">{{ g.config.enabled ? '开启' : '关闭' }}</Badge>
                <Badge tone="note">{{ g.config.mode === 'fixed' ? '固定' : '随机' }}</Badge>
              </div>
            </td>
            <td :class="tdNum">{{ g.sent }} / {{ g.config.perDay }}</td>
            <td :class="tdClass + ' whitespace-nowrap text-fg-muted'">{{ g.nextDueAt ? fmtTime(g.nextDueAt) : '—' }}</td>
            <td :class="tdClass + ' max-w-[16rem] truncate text-xs text-fg-muted'">
              {{ g.config.text ?? '模型读群聊生成' }}
            </td>
            <td :class="tdClass + ' whitespace-nowrap'">
              <div class="flex gap-1.5">
                <Button variant="secondary" size="sm" :disabled="busy" @click="fireNow(g.group)">立刻发一条</Button>
                <Button variant="ghost" size="sm" :disabled="busy" @click="clear(g.group)">清除</Button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-else class="mt-3 px-4 text-sm text-fg-subtle">还没有配置任何群。</p>

      <form class="mt-3 border-t border-line p-4" @submit.prevent="save">
        <div class="flex flex-wrap items-end gap-3">
          <Field label="群" class="min-w-[18rem] flex-1">
            <Select v-if="groups.length > 0" v-model="form.group">
              <option v-for="g in groups" :key="g.openid" :value="g.openid">{{ g.label }}</option>
            </Select>
            <Input v-else v-model="form.group" placeholder="还没有已知的群 —— 先在群里 @ 一次机器人" />
          </Field>
          <Field label="每天次数" class="w-28">
            <Input
              :model-value="String(form.perDay)"
              type="number"
              @update:model-value="(v) => (form.perDay = Math.max(0, Math.min(10, Number(v) || 0)))"
            />
          </Field>
          <Field label="方式" class="w-36">
            <Select v-model="form.mode">
              <option value="random">随机时间</option>
              <option value="fixed">固定时间</option>
            </Select>
          </Field>
          <Field label="固定时间" class="w-28">
            <Input v-model="form.at" placeholder="09:30" />
          </Field>
        </div>
        <div class="mt-3 flex flex-wrap items-end gap-3">
          <Field label="固定内容（留空则由模型读群聊生成）" class="min-w-[18rem] flex-1">
            <Input v-model="form.text" placeholder="留空 = 让模型根据群友最近的话接一句" />
          </Field>
          <label class="flex items-center gap-2 pb-2 text-sm">
            <input v-model="form.enabled" type="checkbox" class="size-4 accent-[var(--accent)]" />
            启用
          </label>
          <Button type="submit" :disabled="busy">保存</Button>
        </div>
      </form>

      <template #footer>
        <p class="text-xs text-fg-subtle">
          <strong class="text-fg-muted">必须从下拉里选群</strong> —— 那是平台的 <code>group_openid</code>。会话列表里显示的是内部会话标识
          （形如 <code>group:群:成员</code>），填进去消息会发往不存在的路径，而且<strong class="text-fg-muted">不会报错</strong>。
          <br />「立刻发一条」无视时间表直接发 —— 时间表故意不可预测，靠等待没法验证它是否工作。
        </p>
      </template>
    </Card>

    <Card>
      <template #header><h2 class="text-sm font-semibold">为什么后台显示「离线」</h2></template>
      <p class="text-sm text-fg-muted">
        QQ 机器人有<strong class="text-fg">两套互斥的收消息方式</strong>，后台那个「离线 / 重新连接」是
        <strong class="text-fg">WebSocket 模式</strong>的状态灯。
      </p>
      <table class="mt-3 w-full border-collapse text-sm">
        <thead>
          <tr>
            <th :class="thClass">方式</th>
            <th :class="thClass">怎么工作</th>
            <th :class="thClass">能用吗</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td :class="tdClass">WebSocket</td>
            <td :class="tdClass">程序主动连上去，维持长连接</td>
            <td :class="tdClass"><Badge tone="bad">不能</Badge> Worker 无法维持长连接</td>
          </tr>
          <tr>
            <td :class="tdClass + ' font-semibold'">Webhook</td>
            <td :class="tdClass">平台主动 POST 到你的 HTTPS 地址</td>
            <td :class="tdClass"><Badge tone="good">可以</Badge> 本项目用的就是它</td>
          </tr>
        </tbody>
      </table>
      <p class="mt-2 text-xs text-fg-subtle">
        所以「离线」<strong class="text-fg-muted">不是故障</strong> —— 回调配好了就照常收发消息。反之，如果点了「重新连接」改成 WebSocket，
        本项目就收不到消息了。
      </p>
    </Card>
  </div>
</template>
