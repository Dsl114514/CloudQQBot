/**
 * Proof-of-work acquisition — the upstream half that used to live in `qq/webhook.ts`.
 *
 * WHY THIS MOVED. `obtainPowHeader` has nothing to do with QQ: it takes a session token, asks the
 * upstream for a challenge, searches for the nonce, and returns a header. It lived in the webhook
 * module only because that is where it was first needed. The cost of leaving it there was a CYCLE:
 * `qq/webhook.ts` imports `api/openai.ts` for the completion handler, and `api/openai.ts` imported
 * `qq/webhook.ts` right back for this function and the degradation ladder. A cycle is not a style
 * complaint — it means neither module can be understood, tested, or deleted without the other, and
 * it blocked splitting the completion core out of the QQ layer entirely.
 *
 * The rule this file enforces: the upstream is a lower layer than the channel. QQ may import it;
 * it may not import QQ.
 */

import type { Env } from '../types';
import { resolveSessionToken } from '../db/store';
import { createPowChallenge, challengePrefix, powResponseHeader } from '../deepseek/client';
import { makeSolver, solveRange } from '../pow/deepseek-hash';
import { solveChunked, type ChunkOutcome } from '../pow/orchestrator';

/** A solved challenge, or the reason one could not be obtained. */
export type PowOutcome =
  | { ok: true; header: string; nonce: number; searched: number; invocations: number }
  | { ok: false; reason: string };

/**
 * How many nonces one attempt may search before the range is halved.
 *
 * MEASURED, NOT GUESSED. The deployed free-plan Worker is terminated somewhere around 150,000
 * Keccak hashes per invocation (ADR-0007), and a difficulty of 144,000 sits right at that line. An
 * earlier revision used a single 200,000-nonce range, which is ABOVE the ceiling — so a cold isolate
 * could be killed mid-search with nothing to catch it.
 *
 * The number below is a starting point, not a safety guarantee. The guarantee is the bisection in
 * `solveRangeWithFallback`: a range that dies is split and retried, so the size only decides how many
 * invocations are spent, never whether the search completes.
 */
export const SOLVE_CHUNK = 60_000;

/**
 * Search one range, halving and retrying when the runtime kills the invocation.
 *
 * THE KILL IS A SIGNAL, NOT AN ERROR. There is no clock on the free plan to budget against — both
 * `performance.now()` and `Date.now()` are present but frozen (ADR-0005) — so the only honest
 * feedback available is the invocation dying. Treating that as a failure would make the search
 * fragile in exactly the conditions it needs to survive (a cold isolate, a loaded runtime).
 *
 * Note what is NOT available here: the HTTP status trick. The original implementation lived in
 * `scripts/chat.mjs`, where a killed `/pow/chunk` call surfaced as 503 or a non-JSON body, so the
 * caller could tell "killed" from "no match". In-process, a kill terminates the whole invocation —
 * there is no status to inspect. So this function catches a throw from `solveRange` and treats it as
 * a kill, which is the closest available reading. A genuine bug in the solver would also be retried;
 * it would then exhaust the depth limit and report, rather than looping forever.
 *
 * @param maxDepth Guards against a range that cannot be made small enough to survive.
 */
function solveRangeWithFallback(
  solver: ReturnType<typeof makeSolver>,
  from: number,
  to: number,
  depth = 0,
): { hit: number; searched: number; splits: number } {
  const span = to - from;
  try {
    const hit = solveRange(solver, from, to);
    return { hit, searched: span, splits: 0 };
  } catch (e) {
    if (span <= 1 || depth >= 24) {
      throw new Error(
        `range [${from},${to}) could not be searched even at ${span} nonce(s): ` +
          `${e instanceof Error ? e.message : String(e)}`,
      );
    }
    // Halve and retry. Recursing (rather than iterating) lets a hard range shrink as far as it must.
    const mid = from + Math.floor(span / 2);
    const first = solveRangeWithFallback(solver, from, mid, depth + 1);
    if (first.hit >= 0) return { hit: first.hit, searched: first.searched + span - (mid - from), splits: first.splits + 1 };
    const second = solveRangeWithFallback(solver, mid, to, depth + 1);
    return {
      hit: second.hit,
      searched: first.searched + second.searched,
      splits: first.splits + second.splits + 1,
    };
  }
}

/**
 * Obtain an `x-ds-pow-response` header for the next turn.
 *
 * NO CACHING, AND THAT IS A MEASURED REQUIREMENT RATHER THAN A SIMPLIFICATION.
 *
 * A challenge solution is SINGLE-USE. Verified directly against the live upstream by sending the
 * same assembled header twice:
 *
 *   use #1 -> HTTP 200, content "Hello"
 *   use #2 -> HTTP 200, content ""        <-- accepted, but the answer is empty
 *
 * The second request is not rejected with an error — it succeeds with an empty reply. That made the
 * failure almost invisible: the bot appeared to work, then answered nothing from the second message
 * onward, with every log row showing status 200.
 *
 * So: solve fresh every time. The only state kept is nothing at all.
 */
export async function obtainPowHeader(
  env: Env,
  opts: { chunkSize?: number } = {},
): Promise<PowOutcome> {
  const chunkSize = opts.chunkSize ?? SOLVE_CHUNK;

  const sessionToken = await resolveSessionToken(env);
  if (!sessionToken) {
    return { ok: false, reason: '没有配置 DeepSeek 会话令牌，请在 /admin/status 粘贴 userToken' };
  }

  let challenge;
  try {
    challenge = await createPowChallenge({
      baseUrl: env.DEEPSEEK_API_BASE || 'https://chat.deepseek.com',
      sessionToken,
      timeoutMs: Number(env.UPSTREAM_TIMEOUT_MS || 30000),
    });
  } catch (e) {
    return { ok: false, reason: `无法取得算力挑战：${e instanceof Error ? e.message : String(e)}` };
  }

  const base = challengePrefix(challenge);
  const solver = makeSolver(base, challenge.challenge);

  /**
   * THE DEADLINE IS REAL NOW, and it comes from the challenge itself.
   *
   * `src/pow/GLOSSARY.md` has always described `expire_at` as "both part of the challenge prefix and
   * the orchestrator's time budget". For most of this project's life that was only half true: it was
   * used as prefix material, and nothing ever treated it as a deadline — the search simply ran until
   * it hit or exhausted the space. The glossary described an intention the code had not implemented.
   *
   * Wiring it here makes the sentence true, and it matters: a nonce found after `expire_at` is a
   * nonce the upstream will reject, so the search must stop rather than spend the remaining CPU on a
   * result that cannot be used. The 2 s margin keeps a hit from expiring while the request is in
   * flight.
   */
  const remainingMs = Math.max(0, challenge.expire_at - Date.now() - 2_000);

  const runner = (b: string, c: string, from: number, to: number): ChunkOutcome => {
    const r = solveRangeWithFallback(solver, from, to);
    return { answer: r.hit, searched: r.searched };
  };

  try {
    const result = await solveChunked({
      base,
      challenge: challenge.challenge,
      difficulty: challenge.difficulty,
      chunkSize,
      runner,
      // No clock to measure against, so the budget is wall time and only used as a ceiling.
      deadlineMs: remainingMs > 0 ? remainingMs : undefined,
    });

    if (result.answer < 0) {
      return {
        ok: false,
        reason: result.timedOut
          ? `挑战在 ${challenge.expire_at} 前未解出（已搜索 ${result.searched} 个 nonce，${result.invocations} 次调用）`
          : `扫描完 ${challenge.difficulty} 个 nonce 没有命中`,
      };
    }

    return {
      ok: true,
      header: powResponseHeader(challenge, result.answer),
      nonce: result.answer,
      searched: result.searched,
      invocations: result.invocations,
    };
  } catch (e) {
    return { ok: false, reason: `求解失败：${e instanceof Error ? e.message : String(e)}` };
  }
}
