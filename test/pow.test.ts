// PoW conformance tests.
//
// These are not decoration. During development five separate "almost right" defects
// shipped plausible digests that never matched a real challenge:
//   1. RC[11] hand-transcribed as 0x800000000000000a instead of 0x000000008000000an
//   2. the pi source index built transposed (SRC[i] instead of SRC[j])
//   3. target words paired hi-with-lo across the two 4-byte halves of each lane
//   4. the 0x06 delimiter written into the wrong half of its word for 3-digit nonces
//   5. dynamic words double-XORed (present in both the static state and the scratch)
// Each was caught only because the official wasm is used here as an independent oracle
// and because chunked search is asserted to agree with a whole-range search. Bare digest
// equality is NOT sufficient — defect 2 passes it.

import { test, describe } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  RATE,
  buildBlock,
  refDigest,
  fastDigest,
  makeSolver,
  solveRange,
  toHex,
} from '../src/pow/deepseek-hash';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_PATH = join(HERE, '..', 'src', 'pow', 'sha3_wasm_bg.wasm');

const BASE = 'sweepsalt_1700000000_';
const NONCES = [0, 1, 7, 9, 10, 99, 100, 999, 1000, 12345, 50000, 143999];

interface Oracle {
  bytes: Buffer;
  solve(challengeHex: string, prefix: string, difficulty: number): number;
}

/** Load DeepSeek's own wasm module and expose it as the oracle. */
async function loadOracle(): Promise<Oracle> {
  const bytes = readFileSync(WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const exp = instance.exports as Record<string, unknown> & {
    memory: WebAssembly.Memory;
    __wbindgen_export_0: (len: number, align: number) => number;
    __wbindgen_add_to_stack_pointer: (delta: number) => number;
    wasm_solve: (ret: number, cp: number, cl: number, pp: number, pl: number, difficulty: number) => void;
  };

  // memory.buffer is detached and replaced whenever the module grows, so never cache a view
  const writeStr = (s: string): [number, number] => {
    const d = new TextEncoder().encode(s);
    const p = exp.__wbindgen_export_0(d.length, 1);
    new Uint8Array(exp.memory.buffer).set(d, p);
    return [p, d.length];
  };

  return {
    bytes,
    /**
     * Ask the official module to solve a challenge we supply. `difficulty` acts as an
     * iteration cap: the scan covers nonce 0..difficulty-1.
     */
    solve(challengeHex, prefix, difficulty) {
      const retptr = exp.__wbindgen_add_to_stack_pointer(-16);
      const [cp, cl] = writeStr(challengeHex);
      const [pp, pl] = writeStr(prefix);
      exp.wasm_solve(retptr, cp, cl, pp, pl, difficulty);
      const dv = new DataView(exp.memory.buffer);
      const status = dv.getInt32(retptr, true);
      const answer = dv.getFloat64(retptr + 8, true);
      exp.__wbindgen_add_to_stack_pointer(16);
      return status === 0 ? -1 : Math.trunc(answer);
    },
  };
}

// Instantiation is async; the module has zero imports so an empty import object is correct.
// A top-level await here keeps the oracle available to the synchronous describe bodies.
const oracle = await loadOracle();

describe('encoding', () => {
  test('the vendored wasm is the official DeepSeek module', () => {
    assert.equal(oracle.bytes.length, 26612);
    const sha = createHash('sha256').update(oracle.bytes).digest('hex').toUpperCase();
    assert.equal(sha, 'B3FCA8CC072C1DEFBD60C02266A8E48BD307A1804AAFF4314900AEA720E72F7D');
  });

  test('message block matches the specification', () => {
    const { block, baseLen, nonceLen } = buildBlock(BASE, 100);
    assert.equal(block.length, RATE);
    assert.equal(baseLen, BASE.length);
    assert.equal(nonceLen, 3);
    assert.equal(String.fromCharCode(...block.subarray(0, baseLen)), BASE);
    assert.equal(String.fromCharCode(...block.subarray(baseLen, baseLen + 3)), '100');
    assert.equal(block[baseLen + 3], 0x06);
    assert.equal(block[RATE - 1], 0x80);
    for (let i = baseLen + 4; i < RATE - 1; i++) assert.equal(block[i], 0, `byte ${i} should be zero`);
  });

  test('delimiter position does not shift with nonce digit count', () => {
    // Three digits put the 0x06 at byte index baseLen+3, which can land in the other
    // half of its 64-bit word relative to a one-digit nonce. Getting that wrong was
    // defect 4 and it only shows up above 99.
    for (const [nonce, len] of [[0, 1], [9, 1], [10, 2], [99, 2], [100, 3], [999, 3], [1000, 4]] as const) {
      const { block } = buildBlock(BASE, nonce);
      assert.equal(block[BASE.length + len], 0x06, `delimiter misplaced for nonce ${nonce}`);
      assert.equal(String.fromCharCode(...block.subarray(BASE.length, BASE.length + len)), String(nonce));
    }
  });
});

describe('oracle agreement', () => {
  test('the official wasm recovers every nonce from a reference digest', () => {
    for (const n of NONCES) {
      const got = oracle.solve(toHex(refDigest(BASE, n)), BASE, n + 1);
      assert.equal(got, n, `wasm failed to recover nonce ${n}`);
    }
  });

  test('fast digest is byte-identical to the reference digest', () => {
    for (const n of NONCES) {
      assert.equal(toHex(fastDigest(BASE, n)), toHex(refDigest(BASE, n)), `digest mismatch at nonce ${n}`);
    }
  });
});

describe('range search', () => {
  test('solveRange finds a nonce inside its range', () => {
    for (const n of NONCES) {
      const s = makeSolver(BASE, toHex(refDigest(BASE, n)));
      assert.equal(solveRange(s, 0, n + 1), n, `solveRange missed nonce ${n}`);
    }
  });

  test('returns -1 when the nonce is outside the range', () => {
    const witness = 5000;
    const s = makeSolver(BASE, toHex(refDigest(BASE, witness)));
    assert.equal(solveRange(s, 0, witness), -1, 'must not be found below its own index');
    assert.equal(solveRange(s, witness + 1, witness + 100), -1, 'must not be found above its own index');
  });

  test('solver state is not corrupted by reuse across ranges', () => {
    const n = 1234;
    const s = makeSolver(BASE, toHex(refDigest(BASE, n)));
    assert.equal(solveRange(s, 0, 500), -1);
    assert.equal(solveRange(s, 500, 1500), n, 'reused solver failed to find the nonce');
    assert.equal(solveRange(s, 0, 500), -1, 'reused solver leaked state between calls');
  });

  // The decisive property: however the search space is divided, ascending chunks with a
  // stop-at-first-hit rule must produce the same answer as one uninterrupted scan.
  test('chunked search agrees with a whole-range search for every split', () => {
    const range = 20000;
    const witness = 17777;
    const challenge = toHex(refDigest(BASE, witness));

    const whole = solveRange(makeSolver(BASE, challenge), 0, range);
    assert.equal(whole, witness, 'whole-range search failed');

    for (const chunks of [1, 2, 3, 7, 8, 23, 64]) {
      const size = Math.ceil(range / chunks);
      let found = -1;
      let invocations = 0;
      for (let k = 0; k < chunks && found < 0; k++) {
        invocations++;
        found = solveRange(makeSolver(BASE, challenge), k * size, Math.min((k + 1) * size, range));
      }
      assert.equal(found, witness, `split into ${chunks} chunks produced ${found}`);
      assert.ok(invocations <= chunks, 'must not run more chunks than the split defines');
    }
  });
});

describe('input validation', () => {
  test('out-of-range inputs are rejected rather than silently truncated', () => {
    assert.throws(() => buildBlock('x'.repeat(RATE), 1), /base too long/);
    assert.throws(() => makeSolver('x'.repeat(RATE), '00'.repeat(32)), /base too long/);
    assert.throws(() => makeSolver(BASE, 'abc'), /64 hex chars/);
  });
});
