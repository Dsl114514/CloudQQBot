/**
 * The degradation ladder — recovering from a poisoned thread.
 *
 * WHY THIS IS ITS OWN MODULE, AND WHY IT OUTLIVED THE API IT WAS WRITTEN FOR.
 *
 * This started life inside the OpenAI-compatible handler, where a caller's stored `session_key` thread
 * could go bad. It then moved to the QQ webhook, which had the same problem. It is now here because the
 * problem is neither of those things: it is a property of the upstream, and any caller that keeps a
 * thread across messages needs it.
 *
 * WHAT IT REPAIRS, precisely. Two upstream failures that both present as "the model said nothing":
 *
 *   1. A stored PARENT MESSAGE ID that upstream has already consumed. Reusing it returns HTTP 200 with
 *      an empty body (ADR-0011) — no error to catch, no status to branch on.
 *   2. A stored SESSION ID that upstream no longer accepts at all.
 *
 * They need different repairs, which is why there are three stages and not one retry.
 */

import type { TurnRequest, TurnOutcome } from './turn';

export interface DegradeOutcome {
  stage: 'stored-thread' | 'no-parent' | 'new-session';
  reply: string;
  sessionId: string | null;
  messageId: string | null;
  error: string | null;
  /** True when stage 3 ran, meaning any stored thread for this key must not be reused. */
  discardedThread: boolean;
}

/**
 * Try the stored thread, then progressively less of it.
 *
 * `complete` is injected because the point of this function is the DECISION SEQUENCE, and testing it
 * should not require standing up the HTTP handler plus a proof-of-work solve. The sequence is what
 * broke twice before, so it is the part that needs pinning.
 */
export async function completeWithDegradation(
  initial: TurnRequest,
  complete: (body: TurnRequest) => Promise<TurnOutcome>,
  onDiscard: () => Promise<void>,
): Promise<DegradeOutcome> {
  // Step 1 — the stored thread.
  let r = await complete(initial);
  let stage: DegradeOutcome['stage'] = 'stored-thread';
  let discardedThread = false;

  // Step 2 — drop the parent pointer, keeping the session.
  //
  // This is the step the earlier implementation lacked. It retried with a fresh proof-of-work solution
  // but the SAME body, so when the parent pointer was the problem the retry was guaranteed to fail —
  // and said so: "empty reply twice, even with a fresh challenge".
  if (r.ok && !r.text && initial.parentMessageId) {
    stage = 'no-parent';
    r = await complete({ ...initial, parentMessageId: null });
  }

  // Step 3 — start a brand-new conversation, and DISCARD the old one.
  //
  // BOTH identifiers are dropped here, and that is the point: step 2 removes only the parent pointer,
  // so if the SESSION is what upstream rejects, step 2 necessarily fails too. Sending neither is the
  // only way to recover in that case — verified against the live API with a session id that does not
  // exist, where every attempt that still carried it came back empty and the failure looked permanent.
  //
  // Without the discard the poisoned session row survives and breaks every later message, which
  // presents as the bot silently dying. Clearing it is what makes this a fix rather than a retry.
  if (r.ok && !r.text) {
    stage = 'new-session';
    await onDiscard();
    discardedThread = true;
    // Deliberately constructed from scratch rather than spread from `initial`, so no session or parent
    // field can survive by accident.
    r = await complete({ model: initial.model, prompt: initial.prompt });
  }

  return {
    stage,
    reply: r.text,
    sessionId: r.sessionId,
    messageId: r.messageId,
    error: r.text ? null : (r.error ?? `the model returned an empty reply at every stage (${stage})`),
    discardedThread,
  };
}
