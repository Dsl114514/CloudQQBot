// Orchestrator tests.
//
// The orchestrator's correctness rests on an argument, not on a mechanism: because a
// match is an exact digest equality and ranges are visited in ascending order with a
// short-circuit, the first hit found equals the smallest matching nonce. That argument
// holds only while those two properties do, and breaking either produces a
// wrong-but-plausible answer. So it is asserted here rather than reasoned about.

import { test, describe } from 'vitest';
import assert from 'node:assert/strict';

import { solveChunked, planChunkSize, localRunner, type ChunkRunner } from '../src/pow/orchestrator';
import { refDigest, toHex, makeSolver, solveRange } from '../src/pow/deepseek-hash';

const BASE = 'orchestrator_test_1700000000_';
const WITNESS = 4321;
const CHALLENGE = toHex(refDigest(BASE, WITNESS));
const DIFFICULTY = 20000;

/** Records the ranges it was asked for, so ordering can be asserted. */
function recordingRunner(): { runner: ChunkRunner; ranges: [number, number][] } {
  const ranges: [number, number][] = [];
  const inner = localRunner();
  const runner: ChunkRunner = (base, challenge, from, to) => {
    ranges.push([from, to]);
    return inner(base, challenge, from, to);
  };
  return { runner, ranges };
}

describe('chunked solving', () => {
  test('finds the answer regardless of how the space is chunked', async () => {
    for (const chunkSize of [1, 7, 1000, 4000, 20000, 99999]) {
      const { runner } = recordingRunner();
      const res = await solveChunked({ base: BASE, challenge: CHALLENGE, difficulty: DIFFICULTY, chunkSize, runner });
      assert.equal(res.answer, WITNESS, `chunkSize ${chunkSize} produced ${res.answer}`);
      assert.equal(res.exhausted, false);
      assert.equal(res.timedOut, false);
    }
  });

  test('visits ranges in ascending order and stops at the first hit', async () => {
    const { runner, ranges } = recordingRunner();
    const res = await solveChunked({ base: BASE, challenge: CHALLENGE, difficulty: DIFFICULTY, chunkSize: 1000, runner });
    assert.equal(res.answer, WITNESS);

    let expected = 0;
    for (const [from, to] of ranges) {
      assert.equal(from, expected, 'ranges must be contiguous and ascending');
      assert.ok(to > from, 'ranges must be non-empty');
      expected = to;
    }
    assert.equal(expected, 5000, 'should have stopped after the range containing the witness');
    assert.equal(res.invocations, 5);
    assert.equal(ranges.at(-1)?.[0], 4000, 'last range must be the one containing the witness');
  });

  test('the witness always lies inside the final searched range', async () => {
    // If ranges were visited in descending order, the loop would return a LARGER nonce
    // whenever the difficulty cap sits above the witness. This is the ascending contract.
    const { runner, ranges } = recordingRunner();
    await solveChunked({ base: BASE, challenge: CHALLENGE, difficulty: DIFFICULTY, chunkSize: 500, runner });
    const last = ranges.at(-1);
    assert.ok(last && last[0] <= WITNESS && WITNESS < last[1], 'the witness must lie inside the last searched range');
  });

  test('agrees with a single-pass search of the whole space', async () => {
    const whole = solveRange(makeSolver(BASE, CHALLENGE), 0, DIFFICULTY);
    assert.equal(whole, WITNESS);
    const { runner } = recordingRunner();
    const chunked = await solveChunked({
      base: BASE,
      challenge: CHALLENGE,
      difficulty: DIFFICULTY,
      chunkSize: 333,
      runner,
    });
    assert.equal(chunked.answer, whole);
  });
});

describe('termination', () => {
  test('reports exhaustion when the answer lies outside the searched space', async () => {
    const { runner } = recordingRunner();
    const res = await solveChunked({
      base: BASE,
      challenge: CHALLENGE,
      difficulty: 1000, // witness is at 4321
      chunkSize: 100,
      runner,
    });
    assert.equal(res.answer, -1);
    assert.equal(res.exhausted, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.searched, 1000, 'the whole space should have been searched exactly once');
    assert.equal(res.invocations, 10);
  });

  test('stops on the deadline without reporting exhaustion', async () => {
    let clock = 0;
    const { runner } = recordingRunner();
    const res = await solveChunked({
      base: BASE,
      challenge: CHALLENGE,
      difficulty: DIFFICULTY,
      chunkSize: 100,
      runner,
      deadlineMs: 250,
      now: () => (clock += 100), // each check advances the clock by 100 ms
    });
    assert.equal(res.timedOut, true);
    assert.equal(res.exhausted, false, 'a timeout is not exhaustion');
    assert.ok(res.invocations < DIFFICULTY / 100, 'should not have walked the whole space');
  });

  test('a runner failure propagates instead of being read as "no match"', async () => {
    const failing: ChunkRunner = () => {
      throw new Error('chunk endpoint 500');
    };
    await assert.rejects(
      () => solveChunked({ base: BASE, challenge: CHALLENGE, difficulty: DIFFICULTY, chunkSize: 100, runner: failing }),
      /chunk endpoint 500/,
    );
  });

  test('rejects impossible plans rather than looping forever', async () => {
    const { runner } = recordingRunner();
    for (const chunkSize of [0, -1, 1.5]) {
      await assert.rejects(
        () => solveChunked({ base: BASE, challenge: CHALLENGE, difficulty: 100, chunkSize, runner }),
        /chunkSize must be a positive integer/,
      );
    }
    await assert.rejects(
      () => solveChunked({ base: BASE, challenge: CHALLENGE, difficulty: 0, chunkSize: 10, runner }),
      /difficulty must be a positive integer/,
    );
  });
});

describe('chunk sizing', () => {
  test('targets a fraction of the CPU budget', () => {
    // 13.6 us/hash was measured on a 2015 laptop core; Cloudflare hardware is faster, so
    // this checks the arithmetic rather than making a capacity claim.
    assert.equal(planChunkSize(13.6, 10, 0.6), 441);
    assert.equal(planChunkSize(1, 10, 0.6), 6000);
    assert.equal(planChunkSize(100000, 10, 0.6), 1, 'never returns zero, however slow the hardware');
    assert.throws(() => planChunkSize(0), /usPerHash must be positive/);
  });
});
