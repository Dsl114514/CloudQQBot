/**
 * DeepSeekHashV1 — the Proof-of-Work DeepSeek's web client solves before every chat
 * completion, reimplemented in TypeScript.
 *
 * WHY THIS EXISTS AT ALL
 * DeepSeek ships the algorithm as a wasm module (`sha3_wasm_bg.wasm`, 26,612 B) that
 * the browser runs. That module is fully Cloudflare-Worker-compatible (zero imports,
 * no WASI, no threads, no shared memory), but its exported entry point is
 *
 *     wasm_solve(retptr, challenge_ptr, challenge_len, prefix_ptr, prefix_len, difficulty)
 *
 * — there is NO start-offset parameter. It always scans nonce 0 upward. On the Workers
 * free plan an invocation gets 10 ms of CPU, and a full difficulty-144,000 scan costs
 * ~230-350 ms, so no single invocation can finish it. The only legal way to spread the
 * work is to search *sub-ranges* across separate invocations, and the official wasm
 * cannot be told where to start. Hence this reimplementation.
 *
 * SPECIFICATION
 * Established empirically against the official wasm as an oracle: 64 candidate
 * encodings were swept and exactly one matched, then it was confirmed by having the
 * wasm recover nonces 0/1/7/999/12345/50000/143999 that this code minted.
 *
 *   - Keccak-f[1600] reduced to 23 rounds (RC[1..23]; RC[0] is never applied)
 *   - rate = 136 bytes = 17 lanes
 *   - message = `${salt}_${expire_at}_` + decimal(nonce) + 0x06
 *   - padded with zeros to 136 bytes, then last byte |= 0x80
 *   - the digest is the first 4 output lanes (32 bytes, little-endian u64)
 *   - answer = the nonce whose digest equals the server's `challenge` hex
 *
 * TWO IMPLEMENTATIONS, ON PURPOSE
 * `refDigest` (BigInt) is slow but transparently correct and is the one the wasm oracle
 * validated. `fastDigest`/`solveRange` (hi/lo u32 lanes) are what production uses, and
 * they are only trustworthy because a test asserts byte-equality with `refDigest`.
 * That test is not optional: five separate "almost right" defects were found this way
 * (a mistyped round constant, a transposed pi index, swapped hi/lo target pairing, the
 * delimiter landing in the wrong half-word, and a double-XOR of the dynamic words), and
 * every one of them produced plausible-looking digests that simply never matched.
 */

/** Keccak-f[1600] round constants. Index 0 is deliberately never used. */
const RC: bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

/** Rho rotation offsets, indexed by lane (x + 5y). */
const RHO = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14,
];

export const RATE = 136;
export const RATE_W = 17;
const ROUNDS = 23;
const M64 = (1n << 64n) - 1n;
const ENC = new TextEncoder();

// ─────────────────────────────────────────────────────────────── reference (BigInt)

function refPermute(A: bigint[], rounds: number): void {
  const rotl = (v: bigint, n: number) => (n === 0 ? v : ((v << BigInt(n)) | (v >> BigInt(64 - n))) & M64);
  const C = new Array<bigint>(5);
  const D = new Array<bigint>(5);
  const B = new Array<bigint>(25);
  for (let r = 1; r <= rounds; r++) {
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (let x = 0; x < 5; x++) D[x] = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1);
    for (let i = 0; i < 25; i++) A[i] ^= D[i % 5];
    for (let i = 0; i < 25; i++) {
      const x = i % 5;
      const y = (i - x) / 5;
      B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[i], RHO[i]);
    }
    for (let i = 0; i < 25; i++) {
      const x = i % 5;
      const y = (i - x) / 5;
      A[i] = B[x + 5 * y] ^ ((~B[((x + 1) % 5) + 5 * y] & M64) & B[((x + 2) % 5) + 5 * y]);
    }
    A[0] ^= RC[r];
  }
}

/**
 * Build the 136-byte message block for a nonce, exactly per the specification.
 * This is the single source of truth for the encoding; everything else derives from it.
 */
export function buildBlock(base: string, nonce: number): { block: Uint8Array; baseLen: number; nonceLen: number } {
  const b = ENC.encode(base);
  if (b.length + 10 + 1 > RATE) throw new Error('base too long for one rate block');
  const block = new Uint8Array(RATE);
  block.set(b, 0);
  const nb = ENC.encode(String(nonce));
  block.set(nb, b.length);
  block[b.length + nb.length] = 0x06;
  block[RATE - 1] |= 0x80;
  return { block, baseLen: b.length, nonceLen: nb.length };
}

/** Reference digest for a nonce. Slow, obvious, validated against the official wasm. */
export function refDigest(base: string, nonce: number): Uint8Array {
  const { block } = buildBlock(base, nonce);
  const A = new Array<bigint>(25).fill(0n);
  for (let i = 0; i < RATE_W; i++) {
    let lane = 0n;
    for (let k = 7; k >= 0; k--) lane = (lane << 8n) | BigInt(block[i * 8 + k]);
    A[i] = lane;
  }
  refPermute(A, ROUNDS);
  const out = new Uint8Array(32);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) {
    let v = A[i];
    for (let k = 0; k < 8; k++) {
      dv.setUint8(i * 8 + k, Number(v & 0xffn));
      v >>= 8n;
    }
  }
  return out;
}

// ──────────────────────────────────────────────────────────────────── fast (u32 pairs)

// Derived from the BigInt table rather than transcribed. A hand-written table is how a
// single wrong nibble in RC[11] silently corrupted all 23 rounds during development.
const RC_HI = new Int32Array(24);
const RC_LO = new Int32Array(24);
for (let i = 0; i < 24; i++) {
  RC_LO[i] = Number(RC[i] & 0xffffffffn) | 0;
  RC_HI[i] = Number((RC[i] >> 32n) & 0xffffffffn) | 0;
}

// pi: B[y][2x+3y] = A[x][y]. Flattened, the destination index is j = y + 5*((2x+3y)%5).
// SRC[j] is the source lane feeding slot j — writing `SRC[i] = i` here (transposed)
// passes every single-nonce digest test and fails every range search.
const SRC = new Int32Array(25);
for (let i = 0; i < 25; i++) {
  const x = i % 5;
  const y = (i - x) / 5;
  SRC[y + 5 * ((2 * x + 3 * y) % 5)] = i;
}

const Ahi = new Int32Array(25);
const Alo = new Int32Array(25);
const Thi = new Int32Array(25);
const Tlo = new Int32Array(25);
const DIG = new Int32Array(10);

/** One 23-round permutation over flat hi/lo lane arrays. */
function permuteFast(hi: Int32Array, lo: Int32Array, tHi: Int32Array, tLo: Int32Array): void {
  for (let r = 1; r <= ROUNDS; r++) {
    // theta
    const c0 = hi[0] ^ hi[5] ^ hi[10] ^ hi[15] ^ hi[20];
    const c1 = hi[1] ^ hi[6] ^ hi[11] ^ hi[16] ^ hi[21];
    const c2 = hi[2] ^ hi[7] ^ hi[12] ^ hi[17] ^ hi[22];
    const c3 = hi[3] ^ hi[8] ^ hi[13] ^ hi[18] ^ hi[23];
    const c4 = hi[4] ^ hi[9] ^ hi[14] ^ hi[19] ^ hi[24];
    const d0 = lo[0] ^ lo[5] ^ lo[10] ^ lo[15] ^ lo[20];
    const d1 = lo[1] ^ lo[6] ^ lo[11] ^ lo[16] ^ lo[21];
    const d2 = lo[2] ^ lo[7] ^ lo[12] ^ lo[17] ^ lo[22];
    const d3 = lo[3] ^ lo[8] ^ lo[13] ^ lo[18] ^ lo[23];
    const d4 = lo[4] ^ lo[9] ^ lo[14] ^ lo[19] ^ lo[24];

    // D[x] = C[x-1] ^ rotl1(C[x+1])
    const r0h = (c0 << 1) | (d0 >>> 31), r0l = (d0 << 1) | (c0 >>> 31);
    const r1h = (c1 << 1) | (d1 >>> 31), r1l = (d1 << 1) | (c1 >>> 31);
    const r2h = (c2 << 1) | (d2 >>> 31), r2l = (d2 << 1) | (c2 >>> 31);
    const r3h = (c3 << 1) | (d3 >>> 31), r3l = (d3 << 1) | (c3 >>> 31);
    const r4h = (c4 << 1) | (d4 >>> 31), r4l = (d4 << 1) | (c4 >>> 31);
    const e0h = c4 ^ r1h, e0l = d4 ^ r1l;
    const e1h = c0 ^ r2h, e1l = d0 ^ r2l;
    const e2h = c1 ^ r3h, e2l = d1 ^ r3l;
    const e3h = c2 ^ r4h, e3l = d2 ^ r4l;
    const e4h = c3 ^ r0h, e4l = d3 ^ r0l;
    for (let i = 0; i < 25; i += 5) {
      hi[i] ^= e0h; lo[i] ^= e0l;
      hi[i + 1] ^= e1h; lo[i + 1] ^= e1l;
      hi[i + 2] ^= e2h; lo[i + 2] ^= e2l;
      hi[i + 3] ^= e3h; lo[i + 3] ^= e3l;
      hi[i + 4] ^= e4h; lo[i + 4] ^= e4l;
    }

    // rho + pi, written into the temp arrays in destination order
    for (let i = 0; i < 25; i++) {
      const src = SRC[i];
      const n = RHO[src];
      let h = hi[src];
      let l = lo[src];
      if (n !== 0) {
        if (n < 32) {
          const nh = (h << n) | (l >>> (32 - n));
          l = (l << n) | (h >>> (32 - n));
          h = nh;
        } else if (n === 32) {
          const t = h; h = l; l = t;
        } else {
          const m = n - 32;
          const nh = (l << m) | (h >>> (32 - m));
          l = (h << m) | (l >>> (32 - m));
          h = nh;
        }
      }
      tHi[i] = h;
      tLo[i] = l;
    }

    // chi + iota
    for (let i = 0; i < 25; i += 5) {
      const b0h = tHi[i], b0l = tLo[i];
      const b1h = tHi[i + 1], b1l = tLo[i + 1];
      const b2h = tHi[i + 2], b2l = tLo[i + 2];
      const b3h = tHi[i + 3], b3l = tLo[i + 3];
      const b4h = tHi[i + 4], b4l = tLo[i + 4];
      hi[i] = b0h ^ (~b1h & b2h); lo[i] = b0l ^ (~b1l & b2l);
      hi[i + 1] = b1h ^ (~b2h & b3h); lo[i + 1] = b1l ^ (~b2l & b3l);
      hi[i + 2] = b2h ^ (~b3h & b4h); lo[i + 2] = b2l ^ (~b3l & b4l);
      hi[i + 3] = b3h ^ (~b4h & b0h); lo[i + 3] = b3l ^ (~b4l & b0l);
      hi[i + 4] = b4h ^ (~b0h & b1h); lo[i + 4] = b4l ^ (~b0l & b1l);
    }
    hi[0] ^= RC_HI[r];
    lo[0] ^= RC_LO[r];
  }
}

/** A prepared search over one (base, challenge) pair. Reusable across ranges. */
export interface Solver {
  readonly baseLen: number;
  readonly difficulty: number;
  readonly mhi: Int32Array;
  readonly mlo: Int32Array;
  readonly firstWord: number;
  readonly endWord: number;
  readonly scratch: Uint8Array;
  readonly tplRegion: Uint8Array;
  readonly t: Int32Array;
}

/** Precompute everything that does not depend on the nonce. */
export function makeSolver(base: string, challengeHex: string): Solver {
  const b = ENC.encode(base);
  if (b.length + 10 + 1 > RATE) throw new Error('base too long for one rate block');
  if (challengeHex.length !== 64) throw new Error('challenge must be 64 hex chars');

  const tpl = new Uint8Array(RATE);
  tpl.set(b, 0);
  tpl[RATE - 1] = 0x80;

  const mhi = new Int32Array(RATE_W);
  const mlo = new Int32Array(RATE_W);
  for (let j = 0; j < RATE_W; j++) {
    const o = j * 8;
    mlo[j] = tpl[o] | (tpl[o + 1] << 8) | (tpl[o + 2] << 16) | (tpl[o + 3] << 24);
    mhi[j] = tpl[o + 4] | (tpl[o + 5] << 8) | (tpl[o + 6] << 16) | (tpl[o + 7] << 24);
  }

  // The variable region: the word holding the tail of `base`, plus every word touched by
  // decimal(nonce) or the 0x06 delimiter. Those are rebuilt byte-by-byte each iteration.
  // Half-word shift arithmetic instead is how the delimiter ended up in the wrong half of
  // its word for 3-digit nonces.
  const firstWord = Math.floor(b.length / 8);
  const endWord = Math.min(RATE_W, Math.ceil((b.length + 10 + 1) / 8) + 1);
  const scratch = new Uint8Array((endWord - firstWord) * 8);
  scratch.set(tpl.subarray(firstWord * 8, endWord * 8));

  // These words must be ZERO in the precomputed state: solveRange XORs the rebuilt words
  // in every iteration, so leaving the template bytes here XORs them away to nothing.
  for (let j = firstWord; j < endWord; j++) {
    mhi[j] = 0;
    mlo[j] = 0;
  }

  const ch = new Uint8Array(32);
  for (let i = 0; i < 32; i++) ch[i] = parseInt(challengeHex.slice(i * 2, i * 2 + 2), 16);
  const t = new Int32Array(8);
  for (let i = 0; i < 8; i++) t[i] = ch[i * 4] | (ch[i * 4 + 1] << 8) | (ch[i * 4 + 2] << 16) | (ch[i * 4 + 3] << 24);

  return { baseLen: b.length, difficulty: 0, mhi, mlo, firstWord, endWord, scratch, tplRegion: scratch.slice(), t };
}

function writeDynamic(s: Solver, nonce: number): void {
  const { scratch, firstWord, baseLen } = s;
  scratch.set(s.tplRegion);
  let n = nonce;
  let len = 0;
  do {
    DIG[len++] = 48 + (n % 10);
    n = (n / 10) | 0;
  } while (n > 0);
  let pos = baseLen - firstWord * 8;
  for (let k = len - 1; k >= 0; k--) scratch[pos++] = DIG[k];
  scratch[pos] = 0x06;
}

/**
 * Search nonce range [from, to) and return the matching nonce, or -1.
 *
 * This is the chunking primitive. Because a match is defined by an exact digest, the
 * result is independent of how the range is split: run the chunks in ascending order
 * and stop at the first hit, and the answer is identical to scanning [0, difficulty)
 * in one pass.
 */
export function solveRange(s: Solver, from: number, to: number): number {
  const { mhi, mlo, firstWord, endWord, scratch, t } = s;
  const t0 = t[0], t1 = t[1], t2 = t[2], t3 = t[3], t4 = t[4], t5 = t[5], t6 = t[6], t7 = t[7];

  for (let nonce = from; nonce < to; nonce++) {
    for (let j = 0; j < RATE_W; j++) {
      Ahi[j] = mhi[j];
      Alo[j] = mlo[j];
    }
    for (let j = RATE_W; j < 25; j++) {
      Ahi[j] = 0;
      Alo[j] = 0;
    }

    writeDynamic(s, nonce);

    for (let j = firstWord; j < endWord; j++) {
      const o = (j - firstWord) * 8;
      Alo[j] ^= scratch[o] | (scratch[o + 1] << 8) | (scratch[o + 2] << 16) | (scratch[o + 3] << 24);
      Ahi[j] ^= scratch[o + 4] | (scratch[o + 5] << 8) | (scratch[o + 6] << 16) | (scratch[o + 7] << 24);
    }

    permuteFast(Ahi, Alo, Thi, Tlo);

    // Lane i occupies bytes [8i, 8i+8), so in the consecutive u32 view of `t`:
    //   lo = first 4 bytes -> t[2i],  hi = last 4 bytes -> t[2i+1].
    // Pairing hi with t[2i] compares the halves swapped and never matches any nonce.
    if (Alo[0] === t0 && Ahi[0] === t1 && Alo[1] === t2 && Ahi[1] === t3 &&
        Alo[2] === t4 && Ahi[2] === t5 && Alo[3] === t6 && Ahi[3] === t7) {
      return nonce;
    }
  }
  return -1;
}

/** Fast digest of one nonce. Cross-checked against `refDigest` by the test suite. */
export function fastDigest(base: string, nonce: number): Uint8Array {
  const { block } = buildBlock(base, nonce);
  const hi = new Int32Array(25);
  const lo = new Int32Array(25);
  for (let j = 0; j < RATE_W; j++) {
    const o = j * 8;
    lo[j] = block[o] | (block[o + 1] << 8) | (block[o + 2] << 16) | (block[o + 3] << 24);
    hi[j] = block[o + 4] | (block[o + 5] << 8) | (block[o + 6] << 16) | (block[o + 7] << 24);
  }
  permuteFast(hi, lo, new Int32Array(25), new Int32Array(25));
  const out = new Uint8Array(32);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) {
    dv.setInt32(i * 8, lo[i], true);
    dv.setInt32(i * 8 + 4, hi[i], true);
  }
  return out;
}

export const toHex = (u8: Uint8Array): string =>
  Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
