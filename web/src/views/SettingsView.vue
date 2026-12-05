<script setup lang="ts">
/**
 * Settings: global defaults, per-group overrides, access rules, and retention.
 *
 * WHY GROUP OVERRIDES ARE STORED AS PARTIALS AND DISPLAYED RESOLVED. The stored override says only what a
 * group DISAGREES with; the effective value is what actually applies. Showing only the override makes "I
 * turned thinking on globally but this group still does not use it" invisible, so both are shown — and a
 * blank field means "inherit", which is a real third state next to on and off.
 *
 * That third state is why the mode controls are tri-state selects rather than checkboxes: a checkbox cannot
 * express "unset", and collapsing unset into "off" would silently override the global setting the first
 * time a group was edited.
 *
 * THE PROVIDER SECTION IS GONE. This file used to be 841 lines, and more than half of it was the
 * OpenAI-compatible endpoint manager: kind, timeout, an editable endpoint list with reordering, per-endpoint
 * API keys, a models probe, a real-completion test, and a shape diagnostic. All of it was removed with
 * `src/providers/*` — the endpoints no longer exist to configure (ADR-0026). Keeping the UI would have left
 * a page whose every control posted to a 404.
 */
import { ref, computed, onMounted } from 'vue';
import {
  api,
  getSettings,
  saveGlobalSettings,
  saveGroupSettings,
  getAccess,
  type SettingsResponse,
  type Settings,
  type AccessRules,
  type KnownGroup,
} from '../api';
import Card from '../components/ui/Card.vue';
import Badge from '../components/ui/Badge.vue';
import Banner from '../components/ui/Banner.vue';
import Button from '../components/ui/Button.vue';
import Field from '../components/ui/Field.vue';
import Input from '../components/ui/Input.vue';
import Select from '../components/ui/Select.vue';
import Textarea from '../components/ui/Textarea.vue';

const emit = defineEmits<{ changed: [] }>();

const settings = ref<SettingsResponse | null>(null);
const access = ref<{ rules: AccessRules; knownGroups: KnownGroup[] } | null>(null);
const error = ref<string | null>(null);
const note = ref<string | null>(null);
const busy = ref(false);

// Global form, seeded from the server.
const g = ref<Settings>({
  modes: { thinking: false, search: false },
  persona: '',
  allowProactive: true,
  model: 'deepseek-web',
});

// Per-group form. `thinking`/`search` are tri-state: '' = inherit, 'true'/'false' = override.
const selectedGroup = ref('');
const groupForm = ref({ thinking: '', search: '', persona: '', allowProactive: '', model: '' });

// Access form, one id per line.
const accessForm = ref({ mode: 'open' as 'open' | 'closed', users: '', groups: '', deniedUsers: '', deniedGroups: '' });

// Retention.
const purgeDays = ref('7');

/**
 * Password change form.
 *
 * The current password is required even though the caller is already signed in: it guards against a
 * session left open on a shared machine being used to lock the owner out, and against a mistyped new
 * password becoming unrecoverable (there is no reset link — recovery is `wrangler d1 execute`).
 */
const pwForm = ref({ current: '', next: '', confirm: '' });
const pwNote = ref<string | null>(null);
const pwError = ref<string | null>(null);

const knownGroups = computed(() => settings.value?.groups ?? []);

/** The selected group's stored entry, or undefined when it inherits everything. */
const overrideFor = computed(() => knownGroups.value.find((x) => x.group === selectedGroup.value));

/** Split a textarea into ids, dropping blanks so a trailing newline is not an empty id. */
function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function load() {
  try {
    const [s, a] = await Promise.all([getSettings(), getAccess()]);
    settings.value = s;
    access.value = a;
    g.value = { ...s.global, modes: { ...s.global.modes } };
    accessForm.value = {
      mode: a.rules.mode,
      users: a.rules.users.join('\n'),
      groups: a.rules.groups.join('\n'),
      deniedUsers: a.rules.deniedUsers.join('\n'),
      deniedGroups: a.rules.deniedGroups.join('\n'),
    };
    // Default the per-group picker to the first known group, so the section is usable without a guess.
    if (!selectedGroup.value && knownGroups.value.length > 0) {
      selectedGroup.value = knownGroups.value[0].group;
      syncGroupForm();
    }
    error.value = null;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

/** Load the selected group's stored override into the form, or blanks when it has none. */
function syncGroupForm() {
  const entry = overrideFor.value;
  const o = entry?.override ?? {};
  groupForm.value = {
    // '' means "no override", which is different from a stored false.
    thinking: o.modes?.thinking === undefined ? '' : String(o.modes.thinking),
    search: o.modes?.search === undefined ? '' : String(o.modes.search),
    persona: o.persona ?? '',
    allowProactive: o.allowProactive === undefined ? '' : String(o.allowProactive),
    model: o.model ?? '',
  };
}

async function saveGlobal() {
  busy.value = true;
  note.value = null;
  try {
    const r = await saveGlobalSettings({
      thinking: String(g.value.modes.thinking),
      search: String(g.value.modes.search),
      persona: g.value.persona,
      model: g.value.model,
      allowProactive: String(g.value.allowProactive),
    });
    note.value = r.detail;
    await load();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function saveGroup() {
  if (!selectedGroup.value) return;
  busy.value = true;
  note.value = null;
  try {
    const fields: Record<string, string> = { group: selectedGroup.value };
    // Only send fields that carry a decision. An empty string means inherit, and sending it as a value
    // would override the global setting instead of deferring to it.
    if (groupForm.value.thinking !== '') fields.thinking = groupForm.value.thinking;
    if (groupForm.value.search !== '') fields.search = groupForm.value.search;
    if (groupForm.value.persona.trim()) fields.persona = groupForm.value.persona;
    if (groupForm.value.allowProactive !== '') fields.allowProactive = groupForm.value.allowProactive;
    if (groupForm.value.model.trim()) fields.model = groupForm.value.model;

    const r = await saveGroupSettings(fields);
    note.value = r.detail;
    await load();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function clearGroup() {
  if (!selectedGroup.value || !confirm('清除这个群的设置，恢复继承全局默认？')) return;
  busy.value = true;
  try {
    const r = await saveGroupSettings({ group: selectedGroup.value, clear: 'on' });
    note.value = r.detail;
    await load();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function saveAccessRules() {
  busy.value = true;
  note.value = null;
  try {
    const body = new URLSearchParams();
    body.set('mode', accessForm.value.mode);
    for (const [key, value] of Object.entries({
      users: accessForm.value.users,
      groups: accessForm.value.groups,
      deniedUsers: accessForm.value.deniedUsers,
      deniedGroups: accessForm.value.deniedGroups,
    })) {
      for (const id of lines(value)) body.append(key, id);
    }
    const res = await fetch('/admin/api/access', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
    });
    const r = (await res.json()) as { ok: boolean; detail: string };
    note.value = r.detail;
    await load();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function changePassword() {
  pwNote.value = null;
  pwError.value = null;
  busy.value = true;
  try {
    const r = (await api.postForm('/admin/password', {
      current: pwForm.value.current,
      next: pwForm.value.next,
      confirm: pwForm.value.confirm,
    })) as { ok: boolean; detail: string };
    pwNote.value = r.detail;
    pwForm.value = { current: '', next: '', confirm: '' };
  } catch (e) {
    pwError.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function purgeSessions() {  busy.value = true;
  note.value = null;
  try {
    const r = (await api.postForm('/admin/qq/purge-sessions', { days: String(Number(purgeDays.value) || 0) })) as {
      ok: boolean;
      detail: string;
    };
    note.value = r.detail;
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-baseline gap-2">
      <h1 class="text-base font-semibold">设置</h1>
      <span class="text-xs text-fg-muted">全局默认、按群覆盖、黑白名单</span>
    </div>

    <Banner v-if="error" tone="bad">{{ error }}</Banner>
    <Banner v-if="note" tone="good">{{ note }}</Banner>

    <!-- Global defaults. -->
    <Card>
      <template #header><h2 class="text-sm font-semibold">全局默认</h2></template>
      <p class="mb-3 text-sm text-fg-muted">
        这里是<b class="text-fg">所有群</b>的默认值。某个群可以覆盖其中任意一项，没覆盖的会跟着这里变。
      </p>

      <div class="flex flex-wrap items-end gap-3">
        <Field label="深度思考" class="w-36" hint="每条回复都先推理">
          <Select v-model="g.modes.thinking">
            <option :value="true">开启</option>
            <option :value="false">关闭</option>
          </Select>
        </Field>
        <Field label="联网搜索" class="w-36" hint="会明显变慢">
          <Select v-model="g.modes.search">
            <option :value="true">开启</option>
            <option :value="false">关闭</option>
          </Select>
        </Field>
        <Field label="主动发言" class="w-36" hint="定时任务可以不经 @ 直接发">
          <Select v-model="g.allowProactive">
            <option :value="true">允许</option>
            <option :value="false">禁止</option>
          </Select>
        </Field>
        <Field label="模型标签" class="w-44" hint="只是上游的路由提示">
          <Input v-model="g.model" />
        </Field>
      </div>

      <Field label="人格（附加在每条消息前）" class="mt-3">
        <Textarea v-model="g.persona" :rows="3" placeholder="例如：回答用粤语，不要用 emoji。" />
      </Field>

      <div class="mt-3">
        <Button :disabled="busy" @click="saveGlobal">保存全局默认</Button>
      </div>
    </Card>

    <!-- Per-group overrides. -->
    <Card>
      <template #header>
        <h2 class="text-sm font-semibold">按群覆盖</h2>
        <Badge v-if="overrideFor?.overridden" tone="accent">已覆盖</Badge>
        <Badge v-else tone="neutral">全部继承</Badge>
      </template>

      <p v-if="knownGroups.length === 0" class="text-sm text-fg-subtle">
        还没有已知的群 —— 先在群里 @ 一次机器人，这里才有可选的群。
      </p>

      <template v-else>
        <Field label="群" class="max-w-md">
          <Select v-model="selectedGroup" @update:model-value="syncGroupForm">
            <option v-for="x in knownGroups" :key="x.group" :value="x.group">{{ x.label }}</option>
          </Select>
        </Field>

        <Banner tone="note" class="mt-3">
          <b>留空 = 继承全局</b>。这是第三种状态，和「开启」「关闭」都不同 —— 只有填了值才会覆盖。
        </Banner>

        <div class="mt-3 flex flex-wrap items-end gap-3">
          <Field label="深度思考" class="w-40">
            <Select v-model="groupForm.thinking">
              <option value="">继承全局</option>
              <option value="true">开启</option>
              <option value="false">关闭</option>
            </Select>
          </Field>
          <Field label="联网搜索" class="w-40">
            <Select v-model="groupForm.search">
              <option value="">继承全局</option>
              <option value="true">开启</option>
              <option value="false">关闭</option>
            </Select>
          </Field>
          <Field label="主动发言" class="w-40">
            <Select v-model="groupForm.allowProactive">
              <option value="">继承全局</option>
              <option value="true">允许</option>
              <option value="false">禁止</option>
            </Select>
          </Field>
          <Field label="模型标签" class="w-44">
            <Input v-model="groupForm.model" placeholder="留空 = 继承" />
          </Field>
        </div>

        <Field label="人格（留空 = 继承）" class="mt-3">
          <Textarea v-model="groupForm.persona" :rows="2" placeholder="留空 = 用全局人格" />
        </Field>

        <div class="mt-3 flex gap-2">
          <Button :disabled="busy" @click="saveGroup">保存这个群的覆盖</Button>
          <Button variant="secondary" :disabled="busy || !overrideFor?.overridden" @click="clearGroup">
            清除覆盖，恢复继承
          </Button>
        </div>

        <!-- What actually applies, resolved. The stored override alone cannot answer "will this group
             think?", because an unset field silently follows the global value. -->
        <dl v-if="overrideFor" class="mt-4 grid gap-x-6 gap-y-1.5 border-t border-line pt-3 text-sm sm:grid-cols-[auto_1fr]">
          <dt class="text-fg-muted">实际生效 · 深度思考</dt>
          <dd class="font-medium">{{ overrideFor.effective.modes.thinking ? '开启' : '关闭' }}</dd>
          <dt class="text-fg-muted">实际生效 · 联网搜索</dt>
          <dd class="font-medium">{{ overrideFor.effective.modes.search ? '开启' : '关闭' }}</dd>
          <dt class="text-fg-muted">实际生效 · 主动发言</dt>
          <dd class="font-medium">{{ overrideFor.effective.allowProactive ? '允许' : '禁止' }}</dd>
          <dt class="text-fg-muted">实际生效 · 模型</dt>
          <dd class="font-medium">{{ overrideFor.effective.model }}</dd>
        </dl>
      </template>
    </Card>

    <!-- Access rules. -->
    <Card>
      <template #header><h2 class="text-sm font-semibold">黑白名单</h2></template>

      <Banner tone="warn" class="mb-3">
        <b>黑名单永远优先</b> —— 两边都有的 id 会被拒绝，否则「拉黑」就没有意义。
        默认是开放的：升级不会悄悄让原本能用的群或人突然失效。
      </Banner>

      <Field label="模式" class="max-w-md">
        <Select v-model="accessForm.mode">
          <option value="open">开放 —— 除非被拉黑，谁都能用</option>
          <option value="closed">仅白名单 —— 只有列出的才可用</option>
        </Select>
      </Field>

      <div class="mt-3 grid gap-3 md:grid-cols-2">
        <Field label="白名单 · 用户 openid（每行一个）">
          <Textarea v-model="accessForm.users" :rows="4" placeholder="一行一个" />
        </Field>
        <Field label="白名单 · 群 group_openid（每行一个）">
          <Textarea v-model="accessForm.groups" :rows="4" placeholder="一行一个" />
        </Field>
        <Field label="黑名单 · 用户 openid（每行一个）">
          <Textarea v-model="accessForm.deniedUsers" :rows="4" placeholder="一行一个" />
        </Field>
        <Field label="黑名单 · 群 group_openid（每行一个）">
          <Textarea v-model="accessForm.deniedGroups" :rows="4" placeholder="一行一个" />
        </Field>
      </div>

      <p class="mt-2 text-xs text-fg-subtle">
        被拒绝的消息<b class="text-fg-muted">不会被回复，也不告诉对方原因</b>（否则等于提示怎么绕过），但会记进审计台供你自己核对。
        「仅白名单可用」模式下，<b class="text-fg-muted">白名单里有该用户或该群即通过</b> —— 私聊没有群，所以不会被群白名单无谓地挡掉。
      </p>

      <div class="mt-3">
        <Button :disabled="busy" @click="saveAccessRules">保存黑白名单</Button>
      </div>
    </Card>

    <!-- Retention. -->
    <Card>
      <template #header><h2 class="text-sm font-semibold">会话清理</h2></template>
      <p class="text-sm text-fg-muted">删除超过指定天数没有活动过的会话记录。被<b class="text-fg">保留</b>的会话不受影响。</p>
      <div class="mt-3 flex flex-wrap items-end gap-3">
        <Field label="超过（天）" class="w-32">
          <Input :model-value="purgeDays" type="number" @update:model-value="(v) => (purgeDays = v)" />
        </Field>
        <Button variant="secondary" :disabled="busy" @click="purgeSessions">清理</Button>
      </div>
    </Card>

    <!-- Password. -->
    <Card>
      <template #header><h2 class="text-sm font-semibold">管理员密码</h2></template>
      <p class="text-sm text-fg-muted">
        改完之后<b class="text-fg">其他设备上的登录会立刻失效</b>，当前这台保持登录。
        密码以 PBKDF2-SHA-256 哈希存在 D1 里，不存明文。
      </p>

      <Banner v-if="settings?.adminPasswordOverride" tone="warn" class="mt-3">
        <b>当前由环境变量 ADMIN_PASSWORD 接管。</b>
        Cloudflare 里设置了这个变量时会覆盖这里保存的密码，所以下面的表单暂时不能改密码。
        要恢复正常，请到 Cloudflare 控制台删除那个变量 —— 删除后会回退到 D1 里保存的这个密码。
      </Banner>

      <form v-else class="mt-3 flex flex-wrap items-end gap-3" @submit.prevent="changePassword">
        <Field label="当前密码" class="min-w-[12rem] flex-1">
          <Input v-model="pwForm.current" type="password" autocomplete="current-password" />
        </Field>
        <Field label="新密码（至少 12 位）" class="min-w-[12rem] flex-1">
          <Input v-model="pwForm.next" type="password" autocomplete="new-password" />
        </Field>
        <Field label="再输一次" class="min-w-[12rem] flex-1">
          <Input v-model="pwForm.confirm" type="password" autocomplete="new-password" />
        </Field>
        <Button type="submit" :disabled="busy">改密码</Button>
      </form>

      <p v-if="pwNote" class="mt-2 text-xs text-good-fg">{{ pwNote }}</p>
      <p v-if="pwError" class="mt-2 text-xs text-bad-fg">{{ pwError }}</p>
    </Card>
  </div>
</template>
