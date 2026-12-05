/**
 * Settings, access rules, and scheduled tasks: the write paths.
 *
 * These all follow the same rule the other admin handlers do — validate on the server and report WHY a
 * value was refused, because the operator is the only person who can fix it and the browser is not a
 * security boundary.
 *
 * A NOTE ON WHAT IS DELIBERATELY NOT VALIDATED HERE: a group id is accepted if it is syntactically an
 * id, not only if the bot has seen an event from it. That is the opposite of the interjection rule, and
 * on purpose — an access rule or a task for a group the bot has not yet heard from is legitimate (you
 * configure it before adding the bot), whereas a SCHEDULED POST to an unseen group can never fire and
 * would fail silently. So the scheduler's own group picker still refuses unknown ids.
 */

import type { Env } from '../types';
import { getGlobalSettings, setGlobalSettings, setGroupSettings, clearGroupSettings, listGroupSettings, resolveSettings, type PartialSettings } from '../settings';
import { getAccessRules, setAccessRules, type AccessList } from '../qq/access';
import { listTasks, normalizeTask, saveTask, deleteTask, getTask, lastRunAt, TASK_LIMITS, parseCron, parseTime, type ScheduledTask } from '../qq/tasks';
import { knownGroups } from './groups';
import { adminPasswordOverride } from './auth';

/** A request whose outcome was WRONG — a bad value, a missing field. Mapped to HTTP 400. */
const result = (ok: boolean, detail: string, extra: Record<string, unknown> = {}) =>
  Response.json({ ok, detail, ...extra }, { status: ok ? 200 : 400 });

/**
 * A DIAGNOSTIC that completed, whatever it found. Always HTTP 200.
 *
 * MEASURED BUG THIS FIXES: the connection probe returned HTTP 400 when it found an endpoint unhealthy, and the
 * console's generic request helper treats any non-2xx as a transport failure — so it threw, and the carefully
 * written diagnostic text was replaced on screen by a bare "400 Bad Request". The operator learned nothing from
 * a feature whose entire purpose is to explain what is wrong.
 *
 * The semantics are the point: the probe REQUEST succeeded. Its FINDING is that an endpoint is down, which is
 * `ok: false` in the body, not a malformed request. HTTP 400 says "your request was bad", and the operator's
 * request was perfectly fine.
 */
const diagnostic = (healthy: boolean, detail: string, extra: Record<string, unknown> = {}) =>
  Response.json({ ok: healthy, detail, ...extra }, { status: 200 });

/**
 * Read a checkbox-ish value from a parsed body.
 *
 * Accepts the forms the three callers actually produce: `"on"` (an HTML checkbox), `"true"`/`"false"`
 * (a script), and a real boolean (JSON). Typed as `unknown` rather than the DOM's `FormDataEntryValue`
 * because these values come from `readBody`, which may have come from JSON — and the Workers type
 * definitions do not include the DOM one at all.
 */
const isOn = (v: unknown): boolean => v === 'on' || v === 'true' || v === '1' || v === true;

/**
 * Parse a JSON body, falling back to form fields.
 *
 * TOLERATING BOTH IS NOT INDULGENCE: the console's own forms post `application/x-www-form-urlencoded`
 * while a `fetch` from a script is easier as JSON, and an endpoint that silently ignores one of the two
 * looks like it accepted the request. Everything ends up as a `Record<string, unknown>`.
 */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  const type = request.headers.get('content-type') ?? '';
  if (type.includes('application/json')) {
    try {
      const parsed = (await request.json()) as unknown;
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  const form = await request.formData();
  const out: Record<string, unknown> = {};
  for (const [k, v] of form.entries()) {
    // A repeated key becomes an array, which is how the multi-time and multi-weekday fields arrive.
    const existing = out[k];
    if (existing === undefined) out[k] = v;
    else if (Array.isArray(existing)) existing.push(v);
    else out[k] = [existing, v];
  }
  return out;
}

/**
 * Read a list from a parsed body, accepting EVERY separator a caller might reasonably use.
 *
 * ACCEPTS COMMA- AND WHITESPACE-SEPARATED VALUES, NOT ONLY REPEATED KEYS. The console splits its input
 * client-side and sends one parameter per value, but a direct API call naturally sends `times=09:00, 21:30`
 * and treating that as a single token produced "至少需要一个有效时间（HH:MM）" for input that clearly
 * contained two valid times. The message named the requirement without revealing that the value had never
 * been split, which is the unhelpful-error class this project keeps fixing.
 *
 * Splitting here is safe for every current caller: openids and time strings contain none of these
 * separators. Blank entries are dropped so a trailing comma is harmless.
 *
 * EXPORTED SO THE TEST EXERCISES THIS FUNCTION rather than a copy of it — a copy is free to drift, and a
 * test over a copy would keep passing while the real code changed.
 */
export const splitList = (v: unknown): string[] => {
  const raw = Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : [];
  return raw
    .flatMap((s) => s.split(/[,，;；\s]+/))
    .map((s) => s.trim())
    .filter(Boolean);
};

/**
 * Build a `PartialSettings` patch from a parsed body, INCLUDING ONLY WHAT WAS SENT.
 *
 * The distinction that matters: an absent field means "leave it alone", while an empty string from a
 * checkbox means "off". Treating them the same would make saving one section silently reset the others,
 * which is the classic partial-update bug.
 *
 * `modes` is assembled once rather than per-field, because the settings object nests it and two separate
 * spreads would have the second clobber the first.
 */
function settingsPatch(body: Record<string, unknown>): PartialSettings {
  const modes: { thinking?: boolean; search?: boolean } = {};
  if (body.thinking !== undefined && body.thinking !== '') modes.thinking = isOn(body.thinking);
  if (body.search !== undefined && body.search !== '') modes.search = isOn(body.search);

  return {
    ...(Object.keys(modes).length > 0 ? { modes } : {}),
    ...(typeof body.persona === 'string' ? { persona: body.persona } : {}),
    ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model } : {}),
    ...(body.allowProactive !== undefined ? { allowProactive: isOn(body.allowProactive) } : {}),
  };
}

// ───────────────────────────────────────────────────────────────────── settings

/** Global defaults plus every group override, resolved for display. */
export async function apiGetSettings(env: Env): Promise<Response> {
  const [global, groups, known] = await Promise.all([getGlobalSettings(env), listGroupSettings(env), knownGroups(env)]);

  // Each override is shown RESOLVED as well as raw: the operator needs to see the effective value, not
  // just the override, or "I set thinking=true globally and this group still does not use it" is invisible.
  const resolved = await Promise.all(
    groups.map(async (g) => {
      const { settings, overridden } = await resolveSettings(env, g.group);
      return { group: g.group, override: g.settings, effective: settings, overridden };
    }),
  );

  return Response.json({
    global,
    groups: resolved,
    knownGroups: known,
    /**
     * Whether `ADMIN_PASSWORD` is in force. The password form needs it: with the override set, saving a new
     * password is refused server-side, so the UI must explain that instead of offering a dead control.
     */
    adminPasswordOverride: Boolean(adminPasswordOverride(env)),
  });
}

export async function apiSetGlobalSettings(env: Env, request: Request): Promise<Response> {
  const body = await readBody(request);
  try {
    const next = await setGlobalSettings(env, settingsPatch(body));
    return result(true, '全局设置已保存', { settings: next });
  } catch (e) {
    return result(false, e instanceof Error ? e.message : String(e));
  }
}

export async function apiSetGroupSettings(env: Env, request: Request): Promise<Response> {
  const body = await readBody(request);
  const group = String(body.group ?? '').trim();
  if (!group) return result(false, '缺少群标识');

  // An explicit "clear" removes the override so the group inherits the globals again. Without it, an
  // operator can never undo a group setting — only overwrite it with a copy of the current defaults,
  // which then stops tracking future global changes.
  if (isOn(body.clear)) {
    await clearGroupSettings(env, group);
    return result(true, '已清除该群设置，恢复继承全局默认');
  }

  const next = await setGroupSettings(env, group, settingsPatch(body));
  return result(true, '该群设置已保存', { settings: next });
}

// ───────────────────────────────────────────────────────────────── access rules

export async function apiGetAccess(env: Env): Promise<Response> {
  const [rules, known] = await Promise.all([getAccessRules(env), knownGroups(env)]);
  return Response.json({ rules, knownGroups: known });
}

export async function apiSetAccess(env: Env, request: Request): Promise<Response> {
  const body = await readBody(request);
  const current = await getAccessRules(env);

  // Each list replaces wholesale when provided, and is left alone when absent — so the console can save
  // one section without having to resend the others (and without a race losing a concurrent change).
  const next: AccessList = {
    mode: body.mode === 'closed' ? 'closed' : body.mode === 'open' ? 'open' : current.mode,
    users: body.users !== undefined ? splitList(body.users) : current.users,
    groups: body.groups !== undefined ? splitList(body.groups) : current.groups,
    deniedUsers: body.deniedUsers !== undefined ? splitList(body.deniedUsers) : current.deniedUsers,
    deniedGroups: body.deniedGroups !== undefined ? splitList(body.deniedGroups) : current.deniedGroups,
  };

  const saved = await setAccessRules(env, next);

  const summary =
    saved.mode === 'closed'
      ? `已保存：仅白名单可用（${saved.users.length} 个用户、${saved.groups.length} 个群）；黑名单 ${saved.deniedUsers.length + saved.deniedGroups.length} 项`
      : `已保存：所有人可用，黑名单 ${saved.deniedUsers.length + saved.deniedGroups.length} 项`;
  return result(true, summary, { rules: saved });
}

// ────────────────────────────────────────────────────────────────────── tasks

export async function apiListTasks(env: Env): Promise<Response> {
  const tasks = await listTasks(env);
  // The last-run time is attached here rather than stored on the task: it changes on every send, and
  // keeping it beside the definition would mean rewriting the definition constantly.
  const withRuns = await Promise.all(tasks.map(async (t) => ({ ...t, lastRunAt: await lastRunAt(env, t.id) })));
  const known = await knownGroups(env);
  return Response.json({ tasks: withRuns, limits: TASK_LIMITS, knownGroups: known });
}

export async function apiSaveTask(env: Env, request: Request): Promise<Response> {
  const body = await readBody(request);
  const group = String(body.group ?? '').trim();
  if (!group) return result(false, '缺少群标识');

  // A cron expression is accepted as an alternative to explicit times, and expanded here so the stored
  // task always uses the same representation — one parser, one display.
  let times = splitList(body.times);
  let weekdays = splitList(body.weekdays).map(Number);
  const cron = String(body.cron ?? '').trim();
  if (cron) {
    const parsed = parseCron(cron);
    if (!parsed) {
      return result(
        false,
        '无法解析这个 cron 表达式。只支持「分 时 * * *」和「分 时 * * 星期」两种形式，例如 `30 21 * * *` 或 `0 9 * * 1,5`。',
      );
    }
    times = parsed.times;
    if (parsed.weekdays.length > 0) weekdays = parsed.weekdays;
  }

  const enabled = body.enabled === undefined ? true : isOn(body.enabled);
  const kind = String(body.kind ?? 'daily');

  const normalized = normalizeTask({
    name: String(body.name ?? '未命名任务'),
    group,
    enabled,
    kind,
    times,
    weekdays,
    everyMinutes: Number(body.everyMinutes ?? 60),
    ...(typeof body.text === 'string' && body.text.trim() ? { text: body.text } : { content: { kind: 'generated' } }),
  });

  if ('error' in normalized) return result(false, normalized.error);

  // A group the bot has never heard from cannot receive a scheduled post, and the failure would be silent.
  // This is the ADR-0015 check, applied to the one place where an unseen id is genuinely unfixable later.
  const known = await knownGroups(env);
  if (!known.some((g) => g.openid === group)) {
    return result(
      false,
      `这个群标识从未出现在任何事件里，定时发送会静默失败：${group.slice(0, 40)}。` +
        (group.includes(':') ? '它看起来像内部会话标识（形如 group:群:成员），请从下拉里选择真正的群。' : '请先在群里 @ 一次机器人。'),
    );
  }

  await saveTask(env, normalized.task);
  const when =
    normalized.task.kind === 'interval'
      ? `每 ${normalized.task.everyMinutes} 分钟`
      : `${normalized.task.kind === 'weekly' ? `每周 ${normalized.task.weekdays.join('、')} ` : '每天 '}${normalized.task.times.join('、')}`;
  return result(true, `已保存「${normalized.task.name}」：${when}`, { task: normalized.task });
}

export async function apiDeleteTask(env: Env, request: Request): Promise<Response> {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  if (!id) return result(false, '缺少任务 id');
  const task = await getTask(env, id);
  if (!task) return result(false, '没有这个任务');
  await deleteTask(env, id);
  return result(true, `已删除「${task.name}」`);
}

/**
 * Run a task immediately, ignoring its schedule.
 *
 * The schedule is deliberately spread over a day, so waiting to see whether it works is not a reasonable
 * way to test one — "it never fired" and "it fired and failed" look identical from outside.
 */
export async function apiRunTask(env: Env, request: Request): Promise<Response> {
  const body = await readBody(request);
  const id = String(body.id ?? '').trim();
  const task = await getTask(env, id);
  if (!task) return result(false, '没有这个任务');

  const { runTaskNow } = await import('../qq/tasks-runner');
  const outcome = await runTaskNow(env, task);
  // Logged like a scheduled run, so a manual test is visible in the same place as the real thing.
  const { writeCallLog } = await import('../db/store');
  await writeCallLog(env.DB, {
    origin: 'qq',
    originRef: task.group,
    model: 'deepseek-web',
    latencyMs: outcome.latencyMs,
    status: outcome.ok ? 200 : 502,
    error: outcome.ok ? null : outcome.detail.slice(0, 200),
    requestBody: { task: true, manual: true, id: task.id, name: task.name },
    responseBody: { detail: outcome.detail, text: outcome.text?.slice(0, 500) },
  });
  return result(outcome.ok, outcome.detail);
}

/**
 * Convert legacy interjection configs into tasks.
 *
 * EXPOSED AS A BUTTON RATHER THAN ONLY RUNNING AUTOMATICALLY. The automatic migration happens on the next
 * incoming event, which may be minutes or days away — so an operator who upgrades during a quiet period
 * would see an empty task list and have no way to tell whether the migration exists at all. Running it on
 * demand makes it observable, and it is idempotent so doing so is harmless.
 */
export async function apiMigrateTasks(env: Env): Promise<Response> {
  const { migrateInterjections } = await import('../qq/tasks');
  const outcome = await migrateInterjections(env);
  if (outcome.migrated === 0) {
    return result(
      true,
      outcome.skipped > 0
        ? `已有 ${outcome.skipped} 个群迁移过，且旧配置没有变化，因此没有改动任何任务。（你在控制台里对任务的编辑不会被覆盖。）`
        : '没有需要迁移的旧配置（未启用或不存在）。',
    );
  }
  return result(
    true,
    `已迁移或更新 ${outcome.migrated} 个群的旧「发牢骚」配置。旧配置仍保留在数据库里，可随时回退。` +
      (outcome.skipped > 0 ? `另有 ${outcome.skipped} 个群未变化，已跳过。` : ''),
    { groups: outcome.groups },
  );
}

/** Validate a time string without saving anything, so the form can warn before submitting. */
export function apiCheckTime(raw: string): Response {
  const parsed = parseTime(raw);
  return Response.json({ ok: parsed !== null, normalized: parsed });
}
