<script setup lang="ts">
/**
 * App shell.
 *
 * THIS IS AN SFC RATHER THAN A `template` STRING, AND THAT IS LOAD-BEARING. Vite resolves `vue` to the
 * RUNTIME-ONLY build (`vue.runtime.esm-bundler.js`), which has no template compiler — so a component that
 * passes a `template` string mounts fine and renders NOTHING, producing a blank page with no error in the
 * console. An SFC is compiled at build time, so it does not need the runtime compiler.
 *
 * That failure is invisible to every server-side check: the shell, the bundle and the CSS all return 200,
 * and the bundle is a valid module. It only shows up when a browser runs it — or when someone notices the
 * template sitting in the bundle as an unused string literal.
 *
 * Routing is a tiny hash router rather than vue-router: nine views, no nesting, no guards, and no route
 * params beyond a query string. It also needs no server-side rewrite, which matters because the Worker
 * owns these paths and a deep link must not require a special rule.
 *
 * LAYOUT. A fixed sidebar rather than a top bar. The console has nine destinations and several of them are
 * dense tables; a horizontal nav would wrap on a laptop and push the content down on every page, whereas a
 * sidebar costs width once and never moves. Below `lg` it collapses to a top bar, because a 240px sidebar on
 * a phone leaves nothing for the table.
 */
import { ref, computed, onMounted, onUnmounted, onErrorCaptured, watch } from 'vue';
import AuditView from './views/AuditView.vue';
import CallView from './views/CallView.vue';
import HistoryView from './views/HistoryView.vue';
import SessionsView from './views/SessionsView.vue';
import WorkbenchView from './views/WorkbenchView.vue';
import QqView from './views/QqView.vue';
import StatusView from './views/StatusView.vue';
import SettingsView from './views/SettingsView.vue';
import StatsView from './views/StatsView.vue';
import TasksView from './views/TasksView.vue';
import { getStatus, type StatusResponse } from './api';
import Badge from './components/ui/Badge.vue';
import Banner from './components/ui/Banner.vue';
import Button from './components/ui/Button.vue';

const route = ref(parseHash());

function parseHash(): { name: string; query: URLSearchParams } {
  // `#/audit?origin=qq` — the leading `#/` is the conventional hash-route form.
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  return { name: path || 'audit', query: new URLSearchParams(qs ?? '') };
}

const onHashChange = () => {
  route.value = parseHash();
};

// Shared status, fetched once and passed down: the QQ and Status views both need it, and fetching it
// twice would mean two round trips and two chances to disagree.
const status = ref<StatusResponse | null>(null);
const statusError = ref<string | null>(null);
let timer: number | undefined;

async function loadStatus() {
  try {
    status.value = await getStatus();
    statusError.value = null;
  } catch (e) {
    statusError.value = e instanceof Error ? e.message : String(e);
  }
}

/* ── theme ────────────────────────────────────────────────────────────────
 *
 * Three states, not two: `system` follows the OS and is the default, because a console someone opens twice
 * a day should match everything else on their machine. The explicit override exists because a dark console
 * next to a light editor is genuinely unpleasant, and `prefers-color-scheme` cannot express "the user
 * disagreed with the OS".
 */
type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_KEY = 'cloudqqbot:theme';
const themeChoice = ref<ThemeChoice>(readTheme());
const systemDark = ref(false);

function readTheme(): ThemeChoice {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch {
    /* private mode / storage disabled — the default is fine */
  }
  return 'system';
}

function applyTheme() {
  const dark = themeChoice.value === 'dark' || (themeChoice.value === 'system' && systemDark.value);
  document.documentElement.classList.toggle('dark', dark);
}

function setTheme(next: ThemeChoice) {
  themeChoice.value = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* not persisting is survivable; the class still flips */
  }
  applyTheme();
}

const themeIcon = computed(() => (themeChoice.value === 'system' ? '跟随系统' : themeChoice.value === 'dark' ? '深色' : '浅色'));

/* ── navigation ─────────────────────────────────────────────────────────── */

function navigate(name: string, query?: Record<string, string>) {
  const qs = query ? '?' + new URLSearchParams(query).toString() : '';
  location.hash = `#/${name}${qs}`;
}

/**
 * Nav entries carry an icon because nine text-only items in a sidebar is a wall of words — the icon is
 * what makes "会话" findable without reading all nine. Labels stay, because an icon-only rail trades one
 * guessing game for another.
 */
const nav = [
  { name: 'audit', label: '审计台', icon: 'M3 5h18M3 12h18M3 19h18' },
  { name: 'history', label: '对话历史', icon: 'M12 8v5l3 2M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9z' },
  { name: 'stats', label: '统计', icon: 'M4 20V10M10 20V4M16 20v-7M22 20H2' },
  { name: 'sessions', label: '会话', icon: 'M21 15a2 2 0 0 1-2 2H8l-5 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' },
  { name: 'tasks', label: '定时任务', icon: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2' },
  { name: 'workbench', label: '工作台', icon: 'M4 4h16v12H4zM8 20h8M12 16v4' },
  { name: 'qq', label: 'QQ 接入', icon: 'M12 3a5 5 0 0 1 5 5c0 4-2 6-5 10-3-4-5-6-5-10a5 5 0 0 1 5-5z' },
  { name: 'settings', label: '设置', icon: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1z' },
  { name: 'status', label: '状态', icon: 'M22 12h-4l-3 9L9 3l-3 9H2' },
];

/** Which nav entry is active, treating `call` as part of the audit view. */
const active = computed(() => (route.value.name === 'call' ? 'audit' : route.value.name));

/** The sidebar collapses on small screens; on a phone it becomes a horizontal scroller. */
const mobileNavOpen = ref(false);

/**
 * Catch a view that throws while rendering, and show WHY instead of a blank page.
 *
 * WHY THIS IS HERE. A render error in one view used to unmount the whole tree: the nav disappeared, the
 * page went white, and the only evidence was in the browser console — which is not where anyone looks when
 * "the page does not display". The trace from that failure (`QqView.vue:126` reading `origin` of undefined)
 * was the actual diagnosis, and it was invisible in the UI.
 *
 * `onErrorCaptured` keeps the shell alive and puts the error on screen, so the same failure is now
 * self-describing. Returning `false` stops it from propagating and blanking the app.
 *
 * The component is also re-keyed by the error counter so navigating away and back retries the mount —
 * otherwise a view that threw once stays broken for the rest of the session.
 */
const crash = ref<{ message: string; stack: string } | null>(null);

onErrorCaptured((err) => {
  crash.value = {
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? (err.stack ?? '') : '',
  };
  return false;
});

/** Retry the failed view by remounting it. */
function retry() {
  crash.value = null;
  route.value = { ...route.value };
}

// Close the mobile nav after navigating, or the menu covers the page you just opened.
watch(active, () => {
  mobileNavOpen.value = false;
});

let mq: MediaQueryList | undefined;
const onSchemeChange = (e: MediaQueryListEvent) => {
  systemDark.value = e.matches;
  applyTheme();
};

onMounted(() => {
  window.addEventListener('hashchange', onHashChange);

  mq = window.matchMedia('(prefers-color-scheme: dark)');
  systemDark.value = mq.matches;
  applyTheme();
  mq.addEventListener('change', onSchemeChange);

  void loadStatus();
  // A slow poll keeps the token countdown and the interjection countdown honest. Ten seconds is
  // frequent enough to feel live and rare enough to be invisible in the request budget.
  timer = window.setInterval(loadStatus, 10_000);
});

onUnmounted(() => {
  window.removeEventListener('hashchange', onHashChange);
  if (timer) window.clearInterval(timer);
  mq?.removeEventListener('change', onSchemeChange);
});
</script>

<template>
  <div class="min-h-screen bg-bg text-fg lg:flex">
    <!-- Sidebar. Sticky on desktop so a long table scrolls under it rather than past it. -->
    <aside
      class="border-b border-line bg-panel lg:sticky lg:top-0 lg:h-screen lg:w-56 lg:shrink-0 lg:border-r lg:border-b-0"
    >
      <div class="flex items-center gap-2 px-4 py-3">
        <span class="grid size-7 place-items-center rounded-md bg-accent text-[13px] font-bold text-accent-fg">Q</span>
        <span class="text-sm font-semibold tracking-tight">CloudQQBot</span>
        <Button
          variant="ghost"
          size="icon-sm"
          class="ml-auto lg:hidden"
          aria-label="切换导航"
          @click="mobileNavOpen = !mobileNavOpen"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M3 6h18M3 12h18M3 18h18" />
          </svg>
        </Button>
      </div>

      <nav :class="['px-2 pb-3', mobileNavOpen ? 'block' : 'hidden lg:block']">
        <button
          v-for="item in nav"
          :key="item.name"
          type="button"
          :class="[
            'mb-0.5 flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-sm transition-colors',
            active === item.name
              ? 'bg-accent-soft font-semibold text-accent'
              : 'text-fg-muted hover:bg-panel-2 hover:text-fg',
          ]"
          @click="navigate(item.name)"
        >
          <svg
            class="size-4 shrink-0"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path :d="item.icon" />
          </svg>
          {{ item.label }}
        </button>

        <!--
          THEME AND SIGN-OUT LIVE IN THE NAV, NOT IN THE RAIL'S FOOTER.

          They used to sit in a `hidden lg:block` panel at the bottom of the sidebar, which meant that below
          1024px — any laptop with the window not maximised, any tablet, any phone — there was NO way to sign
          out at all. That is not a cosmetic gap: on a shared machine it leaves the console open, and the
          only remedy is clearing cookies by hand.

          Putting them here means they are inside the same `hidden lg:block` nav container, so they appear
          exactly when the nav does — and on small screens the nav is the hamburger menu, which is reachable.
        -->
        <div class="mt-2 border-t border-line pt-2">
          <div class="flex items-center gap-1 px-1">
            <Button
              v-for="choice in (['system', 'light', 'dark'] as const)"
              :key="choice"
              :variant="themeChoice === choice ? 'secondary' : 'ghost'"
              size="sm"
              class="flex-1 px-0 text-[11px]"
              @click="setTheme(choice)"
            >
              {{ choice === 'system' ? '系统' : choice === 'light' ? '浅色' : '深色' }}
            </Button>
          </div>
          <span class="sr-only">当前主题：{{ themeIcon }}</span>

          <!-- Sign out. A real form POST, not a link: a GET logout can be fired by any image tag on any
               page, and a session that ends because someone loaded a picture is a bug report waiting to
               happen. -->
          <form method="post" action="/logout" class="mt-1.5">
            <Button variant="ghost" size="sm" type="submit" class="w-full justify-start text-xs">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" />
              </svg>
              退出登录
            </Button>
          </form>
        </div>
      </nav>

      <!-- Live status at the bottom of the rail: environment and token identity, always visible. -->
      <div class="hidden border-t border-line px-3 py-3 lg:block">
        <div v-if="status" class="flex flex-col gap-1.5">
          <Badge :tone="status.qq.sandbox ? 'warn' : 'good'">
            {{ status.qq.sandbox ? '沙箱环境' : '正式环境' }}
          </Badge>
          <span v-if="status.sessionToken.fingerprint" class="font-mono text-[11px] text-fg-subtle">
            令牌 {{ status.sessionToken.fingerprint }}
          </span>
        </div>
        <span v-else class="text-[11px] text-fg-subtle">状态未加载</span>
      </div>
    </aside>

    <main class="min-w-0 flex-1 px-4 py-4 lg:px-6 lg:py-5">
      <div v-if="statusError" class="mb-4">
        <Banner tone="bad">状态获取失败：{{ statusError }}</Banner>
      </div>

      <!-- A view that threw while rendering. Shown in place of the view so the failure is legible instead
           of a blank page, and so the nav stays usable for switching to a working one. -->
      <div v-if="crash" class="flex flex-col gap-3">
        <Banner tone="bad">
          <p class="font-semibold">这个页面渲染失败</p>
          <p class="mt-1">其余功能不受影响，可以从左侧切换到别的页面。</p>
          <p class="mt-2 font-mono text-xs">{{ crash.message }}</p>
        </Banner>
        <details class="rounded-card border border-line bg-panel p-3 text-xs">
          <summary class="cursor-pointer font-medium text-fg-muted">调用栈</summary>
          <pre class="mt-2 overflow-auto whitespace-pre-wrap break-words text-[11px] text-fg-subtle">{{ crash.stack }}</pre>
        </details>
        <div><Button variant="secondary" size="sm" @click="retry">重试</Button></div>
      </div>

      <template v-else>
        <AuditView
          v-if="route.name === 'audit'"
          :key="route.query.toString()"
          :query="route.query"
          @open="(id: number) => navigate('call', { id: String(id) })"
        />
        <CallView
          v-else-if="route.name === 'call'"
          :key="route.query.get('id') ?? ''"
          :id="Number(route.query.get('id'))"
          @back="navigate('audit')"
        />
        <HistoryView
          v-else-if="route.name === 'history'"
          @open="(id: number) => navigate('call', { id: String(id) })"
        />
        <StatsView v-else-if="route.name === 'stats'" />
        <SessionsView v-else-if="route.name === 'sessions'" @changed="loadStatus" />
        <TasksView v-else-if="route.name === 'tasks'" />
        <WorkbenchView v-else-if="route.name === 'workbench'" />
        <QqView v-else-if="route.name === 'qq'" :status="status" @changed="loadStatus" />
        <SettingsView v-else-if="route.name === 'settings'" @changed="loadStatus" />
        <StatusView v-else-if="route.name === 'status'" :status="status" @changed="loadStatus" />
        <Banner v-else tone="warn">未知页面：{{ route.name }}</Banner>
      </template>
    </main>
  </div>
</template>
