/**
 * Server-side console helpers that are not authentication.
 *
 * This file used to hold the credential check as well; that moved to `auth.ts` when the password became
 * a hash in D1 rather than a secret in the environment. What is left is the one aggregate query the
 * console's status view needs.
 *
 * The file also used to be 1,300 lines of server-rendered HTML — one template function per page. The
 * console is a Vue app (see `web/`), so presentation lives in the browser and mutations live in
 * `handlers.ts`. The old renderers were deleted rather than kept, because two UIs over one data model
 * drift apart and the dead one is the one that rots.
 */

import type { Env } from '../types';

export interface RealEventStats {
  /** Rows in call_log with origin='qq'. */
  total: number;
  /** Rows whose origin_ref does NOT look like a synthetic test identifier. */
  real: number;
  /** Timestamp of the newest real event, or null. */
  newestReal: number | null;
}

/**
 * Count events that actually came from QQ, as opposed to the probe events used in testing.
 *
 * THIS IS THE DIAGNOSTIC THAT MATTERS when a bot appears not to work, because it separates two failures
 * that look identical from the outside:
 *
 *   - the callback URL was never configured, so no event ever arrives (real = 0);
 *   - the callback is configured but delivery fails, so events arrive and error (real > 0).
 *
 * Those need completely different fixes, and without this distinction the only available evidence is
 * "the bot did not reply", which is consistent with both.
 *
 * Synthetic events are recognisable because their openids are the literals used in development
 * ("USER_OPENID_test" and friends); a real one is an opaque QQ identifier.
 */
export async function realEventStats(env: Env): Promise<RealEventStats> {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN origin_ref LIKE 'USER_OPENID_%' OR origin_ref = 'unknown' THEN 0 ELSE 1 END) AS real,
            MAX(CASE WHEN origin_ref LIKE 'USER_OPENID_%' OR origin_ref = 'unknown' THEN NULL ELSE created_at END) AS newest_real
       FROM call_log WHERE origin = 'qq'`,
  ).first<{ total: number; real: number | null; newest_real: number | null }>();
  return {
    total: row?.total ?? 0,
    real: row?.real ?? 0,
    newestReal: row?.newest_real ?? null,
  };
}
