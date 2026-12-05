// The empty-reply degradation chain.
//
// WHY THIS NEEDS ITS OWN TESTS: the previous "fix" for an empty reply retried with a fresh
// proof-of-work solution but the SAME request — including the same `parentMessageId`. When the
// parent pointer is what upstream has stopped accepting, that retry cannot succeed, and the
// error message said so out loud: "the model returned an empty reply twice, even with a fresh
// challenge". The challenge was never the problem.
//
// The chain now degrades in three steps, and each step exists for a distinct cause:
//
//   1. stored thread   — normal
//   2. no parent       — the parent pointer is the problem
//   3. new session     — the session itself is the problem, and the stored row is DISCARDED so the
//                        next message does not repeat the same failure
//
// Step 3 is the difference between fixing the problem and hiding it.

import { test, describe } from 'vitest';
import assert from 'node:assert/strict';

import { completeWithDegradation } from '../src/upstream/complete';
import { getSession, putSession, dayKey, clearSession } from '../src/qq/session';
import type { Env } from '../src/types';

/**
 * Drive the degradation chain with a scripted upstream.
 *
 * The chain is exercised directly rather than through the HTTP handler because what needs pinning
 * is the DECISION SEQUENCE — which body is sent at which step, and whether the stored thread is
 * discarded. Going through the handler would also drag in a proof-of-work solve, which is
 * irrelevant here and slow.
 */
async function runChain(
  env: Env,
  sessionKey: string,
  initial: { model: string; prompt: string; sessionId?: string; parentMessageId?: string | null },
  script: (call: number, body: Record<string, unknown>) => { text: string; sessionId?: string | null; messageId?: string | null; ok?: boolean; error?: string | null },
) {
  const calls: Record<string, unknown>[] = [];
  const outcome = await completeWithDegradation(
    initial,
    async (body) => {
      calls.push(body as unknown as Record<string, unknown>);
      const r = script(calls.length - 1, body as unknown as Record<string, unknown>);
      return {
        ok: r.ok ?? true,
        text: r.text,
        sessionId: r.sessionId ?? null,
        messageId: r.messageId ?? null,
        error: r.error ?? null,
      };
    },
    () => clearSession(env, sessionKey),
  );
  return { calls, outcome };
}

/** A D1 stand-in holding only what the session module touches. */
function fakeDb(initial: Record<string, string> = {}) {
  const rows = new Map(Object.entries(initial));
  return {
    rows,
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          const one = String(args[0] ?? '');
          return {
            async first<T>(): Promise<T | null> {
              const v = rows.get(one);
              return (v === undefined ? null : { value: v }) as T;
            },
            async all<T>(): Promise<{ results: T[] }> {
              const prefix = one.replace(/%$/, '');
              return {
                results: [...rows.entries()]
                  .filter(([k]) => k.startsWith(prefix))
                  .map(([key, value]) => ({ key, value })) as T[],
              };
            },
            async run() {
              if (/^\s*DELETE/i.test(sql)) {
                const had = rows.delete(one);
                return { meta: { changes: had ? 1 : 0 } };
              }
              if (/INSERT\s+INTO\s+app_state/i.test(sql)) {
                rows.set(one, String(args[1]));
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
    async batch(stmts: { run: () => Promise<unknown> }[]) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  };
}

const plainEnv = (db: unknown): Env => ({ DB: db, QQ_SESSION_TZ: 'Asia/Shanghai' }) as unknown as Env;

describe('empty-reply degradation chain', () => {
  test('step 2 drops the parent pointer but keeps the session', async () => {
    const db = fakeDb();
    const env = plainEnv(db);
    const day = dayKey(Date.now(), 'Asia/Shanghai');
    await putSession(env, 'c2c:USER', { sessionId: 'sess-1', lastMessageId: '6', day, updatedAt: Date.now() });

    const { calls, outcome } = await runChain(
      env,
      'c2c:USER',
      { model: 'deepseek-web', prompt: 'hi', sessionId: 'sess-1', parentMessageId: '6' },
      // Empty whenever a parent pointer is present; answers once it is gone. This is the reported
      // failure shape, and the reason a retry that keeps the pointer can never succeed.
      (_call, body) =>
        body.parentMessageId
          ? { text: '', sessionId: 'sess-1', messageId: null }
          : { text: '答', sessionId: 'sess-1', messageId: '8' },
    );

    assert.equal(calls.length, 2, 'must try with the parent, then without');
    assert.equal(calls[0].parentMessageId, '6');
    assert.equal(calls[1].parentMessageId, null, 'step 2 clears the pointer');
    assert.equal(calls[1].sessionId, 'sess-1', 'but keeps the session');
    assert.equal(outcome.stage, 'no-parent');
    assert.equal(outcome.reply, '答');
    assert.equal(outcome.discardedThread, false, 'the session is still good');
  });

  test('step 3 starts a new session and reports the thread as discarded', async () => {
    const db = fakeDb();
    const env = plainEnv(db);
    const day = dayKey(Date.now(), 'Asia/Shanghai');
    await putSession(env, 'c2c:USER', { sessionId: 'poisoned', lastMessageId: '6', day, updatedAt: Date.now() });

    const { calls, outcome } = await runChain(
      env,
      'c2c:USER',
      { model: 'deepseek-web', prompt: 'hi', sessionId: 'poisoned', parentMessageId: '6' },
      (_call, body) =>
        body.sessionId === 'poisoned'
          ? { text: '', sessionId: 'poisoned', messageId: null }
          : { text: '新会话的回答', sessionId: 'fresh', messageId: '2' },
    );

    assert.equal(calls.length, 3, 'all three stages attempted');
    assert.equal(calls[2].sessionId, undefined, 'step 3 sends no session at all');
    assert.equal(outcome.stage, 'new-session');
    assert.equal(outcome.reply, '新会话的回答');
    assert.equal(outcome.discardedThread, true, 'the caller must know not to reuse the old session');

    // The point of step 3: the poisoned row is GONE, so the next message cannot repeat this.
    assert.equal(await getSession(env, 'c2c:USER'), null, 'the bad thread must be discarded');
  });

  test('a healthy conversation takes exactly one attempt', async () => {
    const db = fakeDb();
    const env = plainEnv(db);
    const { calls, outcome } = await runChain(
      env,
      'c2c:USER',
      { model: 'deepseek-web', prompt: 'hi', sessionId: 'good', parentMessageId: '4' },
      () => ({ text: '正常回答', sessionId: 'good', messageId: '6' }),
    );
    assert.equal(calls.length, 1, 'no extra requests when the first attempt works');
    assert.equal(outcome.stage, 'stored-thread');
    assert.equal(outcome.discardedThread, false);
  });

  test('no parent pointer means step 2 is skipped, not attempted pointlessly', async () => {
    const db = fakeDb();
    const env = plainEnv(db);
    const { calls, outcome } = await runChain(
      env,
      'c2c:NEW',
      { model: 'deepseek-web', prompt: 'hi' },
      () => ({ text: '', sessionId: null, messageId: null }),
    );
    // With no parent there is nothing to drop, so it goes straight to a new session.
    assert.equal(calls.length, 2, 'step 1, then step 3');
    assert.equal(outcome.stage, 'new-session');
  });

  test('an empty reply that survives every stage is reported, and the row still goes', async () => {
    const db = fakeDb();
    const env = plainEnv(db);
    const day = dayKey(Date.now(), 'Asia/Shanghai');
    await putSession(env, 'c2c:USER', { sessionId: 'bad', lastMessageId: '6', day, updatedAt: Date.now() });

    const { calls, outcome } = await runChain(
      env,
      'c2c:USER',
      { model: 'deepseek-web', prompt: 'hi', sessionId: 'bad', parentMessageId: '6' },
      () => ({ text: '', sessionId: 'bad', messageId: null }),
    );

    assert.equal(calls.length, 3, 'all stages attempted before giving up');
    assert.equal(outcome.reply, '');
    assert.match(outcome.error ?? '', /empty reply at every stage/);
    // Even on total failure the poisoned row must go, or the next message repeats it forever.
    assert.equal(await getSession(env, 'c2c:USER'), null);
  });

  test('each stage makes its own completion call, so each needs its own solution', async () => {
    // REGRESSION for a subtle self-inflicted failure. A proof-of-work solution is SINGLE-USE
    // (ADR-0008): replaying one returns HTTP 200 with an EMPTY answer rather than an error.
    //
    // When one caller-supplied header was handed to all three stages, stages 2 and 3 failed for a
    // reason unrelated to the session being repaired — and failed FAST (no generation happened), so
    // the chain looked broken while quietly doing nothing. The fix is that the caller supplies a
    // fresh solution per attempt; this test pins the contract that makes that necessary.
    const db = fakeDb();
    const env = plainEnv(db);
    let completions = 0;

    await completeWithDegradation(
      { model: 'deepseek-web', prompt: 'hi', sessionId: 'bad', parentMessageId: '9' },
      async () => {
        completions++;
        return { ok: true, text: '', sessionId: 'bad', messageId: null };
      },
      () => clearSession(env, 'c2c:X'),
    );

    assert.equal(
      completions,
      3,
      'three stages means three upstream calls, and a single-use solution cannot cover more than one',
    );
  });
});
