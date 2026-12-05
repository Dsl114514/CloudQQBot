/**
 * Types shared by the Worker and the console.
 *
 * WHY THIS FILE EXISTS. `CallLogRow` and `Settings` used to be declared TWICE — once in `src/types.ts`
 * and once in `web/src/api.ts` — because the two projects had separate tsconfigs and no shared root.
 * The copies were identical on the day they were written, and nothing kept them that way: renaming a
 * column on the server would compile cleanly and produce an empty table in the browser, because the
 * field the view read simply would not be there. That is a silent failure with no error message, which
 * is the same shape of bug `check:views` exists to catch.
 *
 * With the console being rebuilt view by view, the number of places that read these shapes is going up,
 * not down. One declaration is the only version that cannot drift.
 *
 * RULE: this file holds SHAPES ONLY — no imports, no logic, no constants. Anything executable here would
 * have to be bundled into the browser, and the point is that both sides can import it cheaply.
 */

// ─────────────────────────────────────────────────────────────────── call log

/**
 * One call-log row, without bodies.
 *
 * Bodies are omitted deliberately: the audit list shows hundreds of rows and the bodies are the largest
 * part of each. `CallLogDetail` adds them for the single-row view, where they are the whole point.
 */
export interface CallLogRow {
  id: number;
  /** Milliseconds since epoch. */
  created_at: number;
  /**
   * Where the call came from.
   *
   * Typed as `string` rather than a union, because rows written before this fork may carry `access_key`
   * — an origin that no longer exists. Narrowing the type would make every historical row a lie the
   * compiler enforces.
   */
  origin: string;
  /** Free-form identifier within the origin (QQ openid, group openid, admin). */
  origin_ref: string | null;
  model: string;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  latency_ms: number;
  status: number;
  error: string | null;
}

/** One row WITH both bodies. The audit view's detail pane exists to show these. */
export interface CallLogDetail extends CallLogRow {
  request_body: string;
  response_body: string | null;
}

// ──────────────────────────────────────────────────────────────────── settings

/** Which modes are on by default. */
export interface ModeDefaults {
  thinking: boolean;
  search: boolean;
}

/**
 * The global defaults a scope inherits.
 *
 * A GROUP stores only its DIFFERENCES from this (`Partial<Settings>`), which is why changing a global
 * default later moves every group that never overrode it. Storing a full snapshot per group would
 * freeze them at whatever the global happened to be on the day they were created.
 */
export interface Settings {
  modes: ModeDefaults;
  persona: string;
  allowProactive: boolean;
  model: string;
}

/** One group's override, plus what it resolves to. */
export interface GroupSettings {
  group: string;
  override: Partial<Settings>;
  effective: Settings;
  overridden: boolean;
}

// ────────────────────────────────────────────────────────────────── workbench

/** What the console's chat endpoint returns for one turn. */
export interface ChatResult {
  ok: boolean;
  text: string;
  sessionId: string | null;
  messageId: string | null;
  error: string | null;
  /** True when the ladder had to abandon the stored thread and start a new one. */
  discardedThread: boolean;
  /** Which degradation stage produced the reply. */
  stage: string;
}
