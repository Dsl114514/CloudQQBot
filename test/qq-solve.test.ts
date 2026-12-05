// Tests for the self-solving path.
//
// CONTEXT: the bot originally required a pre-warmed proof-of-work cache, and refused to reply
// without one. That requirement came from an estimate of ~350 ms per solve against a 10 ms CPU
// budget. Measurement on the deployed isolate inverted it — the ceiling is ~150,000 hashes and
// a full difficulty-144,000 search is 144,000 of them — so the bot now solves its own
// challenge. The old design's failure mode was worse than slow: a stale cache made the bot
// reply "not ready" while the work was actually entirely affordable.
//
// These tests pin the properties that make self-solving safe:
//   - a missing token is reported, not thrown;
//   - the search covers the space in ascending order and finds the known nonce;
//   - a range that dies is halved rather than abandoned.
//
// WHAT CHANGED IN THIS FORK: the solver moved out of `qq/webhook.ts` into `src/upstream/pow.ts`,
// and the fixed 200,000-nonce chunk was replaced by bisection. The old test asserted that ONE
// iteration covers the whole difficulty — which was true, and was also the bug: 200,000 is above
// the ~150,000 ceiling, so the single range was the thing most likely to be killed. There is no
// longer a constant to assert about; what matters now is that a killed range still converges.

import { test, describe } from 'vitest';
import assert from 'node:assert/strict';

import { obtainPowHeader, SOLVE_CHUNK } from '../src/upstream/pow';
import { qqErrorCode, qqErrorCodeValue, WRONG_ENVIRONMENT_CODES } from '../src/qq/webhook';
import { refDigest, toHex, makeSolver, solveRange } from '../src/pow/deepseek-hash';
import { powResponseHeader } from '../src/deepseek/client';
import { solveChunked } from '../src/pow/orchestrator';
import type { Env } from '../src/types';

/** Minimal in-memory D1 stand-in covering only the app_state reads/writes this path uses. */
function fakeDb(initial: Record<string, string> = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first<T>(): Promise<T | null> {
              if (/SELECT value FROM app_state/i.test(sql)) {
                const v = rows.get(String(args[0]));
                return (v === undefined ? null : { value: v }) as T;
              }
              return null;
            },
            async run() {
              if (/INSERT INTO app_state/i.test(sql)) {
                rows.set(String(args[0]), String(args[1]));
              }
              return { meta: { last_row_id: 0, changes: 1 } };
            },
            async all() {
              return { results: [] };
            },
          };
        },
      };
    },
  };
}

const envWith = (db: unknown, extra: Record<string, unknown> = {}): Env =>
  ({ DB: db, DEEPSEEK_API_BASE: 'https://chat.deepseek.com', UPSTREAM_TIMEOUT_MS: '30000', ...extra }) as unknown as Env;

describe('self-solving proof of work', () => {
  test('a missing session token is reported rather than thrown', async () => {
    const db = fakeDb();
    const out = await obtainPowHeader(envWith(db));
    assert.equal(out.ok, false);
    if (out.ok) return;
    assert.match(out.reason, /userToken/);
  });

  test('the chunk size leaves headroom under the measured ceiling', () => {
    // The measurement: the free-plan ceiling is ~150,000 hashes and difficulty is 144,000, so a
    // whole challenge would just barely fit in one invocation.
    //
    // The old constant was 200,000 — deliberately ABOVE the difficulty, on the reasoning that one
    // pass is cheapest. That reasoning is sound about cost and wrong about survival: a range bigger
    // than the ceiling is the one most likely to be killed, and the cold-isolate wall time is ~4x
    // the warm one. The replacement searches in smaller ranges and halves any that dies, so this
    // number now decides how many invocations are spent, not whether the search completes.
    const CEILING = 150_000;
    assert.ok(SOLVE_CHUNK < CEILING, `SOLVE_CHUNK ${SOLVE_CHUNK} must sit under the ceiling ${CEILING}`);
    assert.ok(SOLVE_CHUNK > 0);
  });

  test('a range that dies is halved and still finds the witness', async () => {
    // Simulates the runtime killing any range wider than `limit`: solving throws for those, which is
    // exactly what an in-process CPU kill looks like (there is no HTTP status to inspect here).
    //
    // THE BISECTION LIVES INSIDE THE RUNNER, NOT AROUND solveChunked. That placement is deliberate:
    // `solveChunked` propagates a runner failure rather than treating it as "no match", because
    // silently returning -1 for an error is indistinguishable from an exhausted search and would waste
    // the caller's whole budget. So a kill must be absorbed by the code that owns the range — which is
    // the runner, exactly as `src/upstream/pow.ts` does it.
    const base = 'killed_1700000000_';
    const witness = 12_345;
    const challenge = toHex(refDigest(base, witness));
    const solver = makeSolver(base, challenge);
    const limit = 4_000;
    let kills = 0;

    const searchWithBisection = (from: number, to: number, depth = 0): number => {
      if (to - from > limit) {
        kills++;
        if (to - from <= 1 || depth >= 24) throw new Error('cannot shrink further');
        const mid = from + Math.floor((to - from) / 2);
        const first = searchWithBisection(from, mid, depth + 1);
        return first >= 0 ? first : searchWithBisection(mid, to, depth + 1);
      }
      return solveRange(solver, from, to);
    };

    const result = await solveChunked({
      base,
      challenge,
      difficulty: 144_000,
      chunkSize: SOLVE_CHUNK,
      runner: (_b, _c, from, to) => ({ answer: searchWithBisection(from, to), searched: to - from }),
    });

    assert.ok(kills > 0, 'the simulation must actually have killed something');
    assert.equal(result.answer, witness, 'bisection must still find the witness after kills');
  });

  test('an exhausted space reports -1 rather than throwing', async () => {
    const base = 'nowhere_1700000000_';
    // A digest no nonce in range can produce, so the search runs out.
    const challenge = '00'.repeat(32);
    const result = await solveChunked({
      base,
      challenge,
      difficulty: 1_000,
      chunkSize: 250,
      runner: (b, c, from, to) => ({ answer: solveRange(makeSolver(b, c), from, to), searched: to - from }),
    });
    assert.equal(result.answer, -1);
    assert.equal(result.exhausted, true);
    assert.equal(result.searched, 1_000);
  });
});

describe('wrong-environment recovery', () => {
  // REGRESSION for a real failure: a group @ message arrived, the model answered, and the reply
  // was thrown away because the send went to the sandbox host while the group was a production
  // group. QQ answered 11292 ("沙箱环境不能访问此资源") for both the passive and proactive attempts,
  // and the error text never mentions the host — so it reads as a permissions problem.
  //
  // The Worker now retries that specific code against the other host, so a misconfigured
  // QQ_SANDBOX costs latency instead of the whole turn.
  test('11292 is recognised from the response body', () => {
    const real = '{"message":"沙箱环境不能访问此资源","code":11292,"err_code":40011028,"trace_id":"abc"}';
    assert.equal(qqErrorCodeValue(real), 11292);
  });

  test('other error codes are distinguished from it', () => {
    // 11255 (unknown recipient) and 22009 (quota) are NOT environment mismatches: retrying
    // them on the other host would be pointless and would double the request count.
    assert.equal(qqErrorCodeValue('{"message":"请求的资源不存在(用户/群已注销)","code":11255}'), 11255);
    assert.equal(qqErrorCodeValue('{"code":22009}'), 22009);
    assert.equal(qqErrorCodeValue('not json'), null);
    assert.equal(qqErrorCodeValue('{"message":"no code"}'), null);
  });

  test('the recognised code set contains only 11292 today', () => {
    // Pinned deliberately: widening this set is a behavioural change worth noticing, because
    // each added code means an extra outbound request on every failure.
    assert.deepEqual([...WRONG_ENVIRONMENT_CODES], [11292]);
  });
});

describe('QQ send-error reporting', () => {
  // Regression test for a real diagnostic failure: a delivery error was logged as a bare
  // "HTTP 400", which is compatible with a closed reply window, an unknown recipient, and an
  // exhausted quota — three problems with three different fixes. QQ's own code distinguishes
  // them, and it was being thrown away.
  test('extracts the code and message QQ actually returned', () => {
    // The exact body observed from the live API.
    const real = '{"message":"请求的资源不存在(用户/群已注销)","code":11255,"err_code":40011028,"trace_id":"abc"}';
    const out = qqErrorCode(real);
    assert.match(out, /11255/);
    assert.match(out, /请求的资源不存在/);
  });

  test('survives bodies that are not the documented shape', () => {
    assert.equal(qqErrorCode('{"code":22009}'), '22009');
    assert.equal(qqErrorCode(''), 'no body');
    assert.equal(qqErrorCode('not json at all'), 'not json at all');
    assert.ok(qqErrorCode('x'.repeat(500)).length <= 60, 'must not dump an unbounded body into a log row');
  });
});

describe('solver equivalence used by the bot', () => {
  // The search walks ascending ranges and stops at the first hit. These assertions tie that rule to
  // the property it depends on: the result must equal a single uninterrupted scan.
  test('ascending ranges stop at the smallest matching nonce', () => {
    const base = 'qqbot_1700000000_';
    const witness = 12_345;
    const challenge = toHex(refDigest(base, witness));
    const DIFFICULTY = 144_000;

    // One uninterrupted scan.
    const whole = solveRange(makeSolver(base, challenge), 0, DIFFICULTY);
    assert.equal(whole, witness);

    // The same space walked in ascending chunks, stopping at the first hit.
    let found = -1;
    let iterations = 0;
    for (let from = 0; from < DIFFICULTY && found < 0; from += SOLVE_CHUNK) {
      iterations++;
      const to = Math.min(from + SOLVE_CHUNK, DIFFICULTY);
      found = solveRange(makeSolver(base, challenge), from, to);
    }
    assert.equal(found, witness, 'chunked search disagreed with the whole-range scan');
    assert.ok(iterations >= 1);
  });

  test('the assembled header decodes to the challenge and the found nonce', () => {
    const challenge = {
      algorithm: 'DeepSeekHashV1',
      challenge: 'ab'.repeat(32),
      salt: 'salt',
      expire_at: 1_700_000_000_000,
      difficulty: 144_000,
      signature: 'sig',
      target_path: '/api/v0/chat/completion',
    };
    const header = powResponseHeader(challenge, 4242);
    const decoded = JSON.parse(Buffer.from(header, 'base64').toString('utf8'));
    assert.equal(decoded.answer, 4242);
    assert.equal(decoded.algorithm, 'DeepSeekHashV1');
    assert.equal(decoded.salt, 'salt');
    assert.equal(decoded.signature, 'sig');
  });
});
