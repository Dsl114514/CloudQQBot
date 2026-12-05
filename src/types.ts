/// <reference types="@cloudflare/workers-types" />

/** Worker bindings and configuration. */
export interface Env {
  /** D1 database holding the call log. */
  DB: D1Database;

  /**
   * The captured DeepSeek `userToken`. Rotated by hand roughly every 6 hours.
   * It is a SECRET, never a var.
   */
  DEEPSEEK_SESSION_TOKEN: string;

  /**
   * OPTIONAL extra gate on the first-run wizard at `/setup`.
   *
   * NOT the admin password, and not a way back in once a password exists: the wizard checks the stored
   * password first, so a deployment that has been claimed cannot be re-opened by knowing this.
   *
   * WHEN UNSET — the default — THE WIZARD IS OPEN, and the first person to set a password becomes the
   * administrator. That is a deliberate trade: requiring this secret made the very first step of a fresh
   * deployment depend on a terminal command and a value the operator had to keep track of. What still
   * protects the window is that it closes permanently the moment a password exists.
   *
   * Set it when the URL will be reachable before you can claim it (a DNS record that resolves immediately,
   * a public repo pointing at the host) and the wizard will then demand it.
   */
  SETUP_TOKEN?: string;

  /**
   * Emergency override for the admin password.
   *
   * WHEN SET, IT IS THE ONLY ACCEPTED PASSWORD: the stored D1 hash is ignored, the first-run wizard stays
   * closed, and every existing session is invalidated (sessions are signed with this value as the key).
   * Removing it restores whatever hash is in D1, so the change is reversible.
   *
   * WHY IT EXISTS: without it, forgetting the password means `wrangler d1 execute` to delete a row — which
   * needs the CLI and an account token. Setting a variable in the Cloudflare dashboard is the same action as
   * editing any binding, and it works from a browser anywhere.
   *
   * NOT the normal way to set a password, and not a secret kept anywhere else: a plain-text value in the
   * Worker's environment. Use it to get back in, then clear it.
   */
  ADMIN_PASSWORD?: string;

  /** QQ bot credentials from the official Agent channel. AppSecret signs the callbacks. */
  QQ_APP_ID: string;
  QQ_APP_SECRET: string;
  /**
   * `"true"` routes message sends to QQ's sandbox API host instead of production.
   *
   * A bot must be sandbox-tested before going live, and the two hosts are not
   * interchangeable: sending to the wrong one is rejected with a message that does not
   * mention the host at all.
   */
  QQ_SANDBOX?: string;
  /**
   * IANA zone used to decide where one chat "day" ends and the next begins.
   *
   * Separate from the server's clock on purpose: a user in UTC+8 should get a new conversation
   * at their own midnight. Defaults to Asia/Shanghai when unset.
   */
  QQ_SESSION_TZ?: string;

  /** Non-secret: upstream base URL. */
  DEEPSEEK_API_BASE: string;
  UPSTREAM_TIMEOUT_MS: string;

  /**
   * Static assets binding for the Vue console.
   *
   * Optional because it only exists once `assets` is configured in wrangler.toml AND a build has been
   * produced — so the code has to tolerate its absence and say so, rather than crash.
   */
  ASSETS?: Fetcher;
}
/**
 * One call-log row, declared in `shared/types.ts` so the console reads the same shape.
 *
 * Bodies are stored whole: the audit view exists to answer "what did it actually ask and answer", so
 * trimming them would remove the feature. That is why `CallLogDetail` adds them rather than the row
 * carrying them everywhere.
 */
export type { CallLogRow, CallLogDetail } from '../shared/types';

/** D1's `.first()` returns null rather than throwing when nothing matches. */
export type Nullable<T> = T | null;
