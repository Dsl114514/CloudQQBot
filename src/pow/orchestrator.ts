/**
 * Chunked proof-of-work orchestration.
 *
 * A free-plan Worker invocation gets 10 ms of CPU, and a full difficulty-144,000 search
 * costs roughly 350 ms of pure computation, so one invocation cannot finish it. The
 * search therefore has to be spread across many invocations:
 *
 *     for each ascending range:  search it, and stop at the first hit
 *
 * Two properties make that equivalent to one uninterrupted scan:
 *
 *   - A match is an EXACT digest equality, so whether a range contains the answer does
 *     not depend on which other ranges were searched.
 *   - Ranges are visited in ascending order and the loop short-circuits, so the first
 *     hit found is the smallest matching nonce, which is what the upstream verifier
 *     expects.
 *
 * Reverse either property and the orchestrator silently returns a wrong-but-plausible
 * answer, which is why test/pow.test.ts asserts chunked == whole-range for several
 * splits rather than trusting the argument above.
 *
 * `runChunk` is injected so this file stays testable without HTTP: the Worker passes a
 * function that searches in-process, and an external driver passes one that POSTs to
 * /pow/chunk.
 */

import { solveRange, makeSolver } from './deepseek-hash';

export interface ChunkPlan {
  /** Lower bound of the search space; always 0 for a fresh challenge. */
  from: number;
  /** Exclusive upper bound: the challenge's difficulty. */
  to: number;
  /** Nonces per invocation. */
  chunkSize: number;
}

export interface ChunkOutcome {
  /** Nonce found in this range, or -1 when the range held no match. */
  answer: number;
  /** Nonces actually searched, for progress reporting. */
  searched: number;
  /** Measured cost of this range, when the runner can report it. */
  cpuMs?: number | null;
  wallMs?: number;
}

export type ChunkRunner = (
  base: string,
  challenge: string,
  from: number,
  to: number,
) => Promise<ChunkOutcome> | ChunkOutcome;

export interface SolveOptions {
  /** `${salt}_${expire_at}_` */
  base: string;
  /** 64-hex target digest. */
  challenge: string;
  /** Upper bound of the search space, from the challenge itself. */
  difficulty: number;
  chunkSize: number;
  runner: ChunkRunner;
  /** Wall-clock ceiling. The challenge dies at 300 s, so this defaults well below it. */
  deadlineMs?: number;
  /** Injected for tests; defaults to Date.now. */
  now?: () => number;
  /** Called after each range, for progress reporting. */
  onProgress?: (p: { from: number; to: number; searched: number; found: boolean }) => void;
}

export interface SolveResult {
  /** The matching nonce, or -1 if the space was exhausted or the deadline passed. */
  answer: number;
  searched: number;
  invocations: number;
  exhausted: boolean;
  timedOut: boolean;
}

/**
 * Search [0, difficulty) in ascending ranges until a match is found.
 *
 * Never throws on exhaustion or timeout — both are ordinary outcomes expressed in the
 * result. A runner failure DOES propagate, because silently returning -1 for an HTTP
 * error would look identical to "no match" and waste the caller's whole budget.
 */
export async function solveChunked(opts: SolveOptions): Promise<SolveResult> {
  const { base, challenge, difficulty, chunkSize, runner } = opts;
  const now = opts.now ?? (() => Date.now());
  const deadline = opts.deadlineMs === undefined ? undefined : now() + opts.deadlineMs;

  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error(`chunkSize must be a positive integer, got ${chunkSize}`);
  }
  if (!Number.isInteger(difficulty) || difficulty < 1) {
    throw new Error(`difficulty must be a positive integer, got ${difficulty}`);
  }

  let searched = 0;
  let invocations = 0;

  for (let from = 0; from < difficulty; from += chunkSize) {
    if (deadline !== undefined && now() >= deadline) {
      return { answer: -1, searched, invocations, exhausted: false, timedOut: true };
    }

    const to = Math.min(from + chunkSize, difficulty);
    invocations++;

    const outcome = await runner(base, challenge, from, to);
    searched += outcome.searched;

    const found = outcome.answer >= 0;
    opts.onProgress?.({ from, to, searched, found });

    if (found) {
      // The first hit in ascending order IS the answer: every earlier range was
      // searched and held no match.
      return { answer: outcome.answer, searched, invocations, exhausted: false, timedOut: false };
    }
  }

  return { answer: -1, searched, invocations, exhausted: true, timedOut: false };
}

/**
 * Decide how many nonces to attempt per invocation.
 *
 * The upstream verifier does not care how the search was split, so the only constraint
 * is arithmetic: stay under the invocation's CPU budget with margin. Consistent overruns
 * are terminated rather than forgiven, so this deliberately targets a fraction of the
 * budget instead of the whole thing.
 */
export function planChunkSize(usPerHash: number, budgetMs = 10, safety = 0.6): number {
  if (!(usPerHash > 0)) throw new Error(`usPerHash must be positive, got ${usPerHash}`);
  const affordable = (budgetMs * safety) / (usPerHash / 1000);
  return Math.max(1, Math.floor(affordable));
}

/** In-process runner: search directly, for callers that are not orchestrating over HTTP. */
export const localRunner =
  (): ChunkRunner =>
  (base, challenge, from, to): ChunkOutcome => {
    const answer = solveRange(makeSolver(base, challenge), from, to);
    return { answer, searched: to - from };
  };

/**
 * HTTP runner: search in another invocation via POST /pow/chunk.
 *
 * This is the shape a local driver uses, because the Worker cannot spend its own
 * subrequest budget (50/request on the free plan) on the ~100-200 ranges a single
 * challenge needs.
 */
export const httpRunner =
  (endpoint: string, headers: Record<string, string> = {}): ChunkRunner =>
  async (base, challenge, from, to): Promise<ChunkOutcome> => {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ base, challenge, from, to }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`chunk endpoint ${res.status}: ${text.slice(0, 300)}`);
    const json = JSON.parse(text) as { answer?: number; searched?: number; cpuMs?: number | null; wallMs?: number };
    return {
      answer: typeof json.answer === 'number' ? json.answer : -1,
      searched: typeof json.searched === 'number' ? json.searched : to - from,
      cpuMs: json.cpuMs ?? null,
      wallMs: json.wallMs,
    };
  };
