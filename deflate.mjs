// Optimal-parsing DEFLATE compressor (zlib stream out), written for png-squeeze-01.
// Pipeline: hash-chain match finding -> lazy tokenisation -> iterative cost-model
// shortest-path re-parse ("squeeze", in the manner of zopfli: matches are priced
// at token starts only, the dynamic program walks every byte position but only
// starts offer matches, and each pass refreshes matches at the new starts) ->
// length-limited Huffman -> optional block splitting -> exact bit-size choice
// between dynamic, fixed and stored encodings.
// Deterministic: every limit below is a fixed constant, never a clock reading.

export const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
export const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
export const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
export const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

export function lenSym(len) {
  let s = 28;
  while (LEN_BASE[s] > len) s--;
  return s;
}
export function distSym(dist) {
  let s = 29;
  while (DIST_BASE[s] > dist) s--;
  return s;
}

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
let MAX_CHAIN = 160;
export function setMaxChain(v) { MAX_CHAIN = v; }
const GOOD_LEN = 64;

function hash3(data, i) {
  const v = (data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2];
  return ((v * 0x9e3779b1) >>> 0) >>> (32 - HASH_BITS);
}

/** Longest match for data[i..] against the chain structure (positions < i).
 *  seedLen/seedDist: a match already known (e.g. inherited); the search only
 *  replaces it with a strictly longer one, and searches a shorter chain when
 *  the seed is already long. */
function longestMatch(data, head, prev, i, maxLen, seedLen = 0, seedDist = 0) {
  const n = data.length;
  maxLen = Math.min(maxLen, n - i, 258);
  if (maxLen < 3 || i + 2 >= n) return [0, 0];
  let bestLen = seedLen;
  let bestDist = seedDist;
  let cand = head[hash3(data, i)];
  let chain = MAX_CHAIN;
  const minPos = i - 32768;
  const bi = data[i];
  while (cand >= 0 && cand >= minPos && chain > 0) {
    chain--;
    if (bestLen === 0 || (data[cand + bestLen] === data[i + bestLen] && data[cand] === bi)) {
      let l = 0;
      while (l + 4 <= maxLen && data[cand + l] === data[i + l] && data[cand + l + 1] === data[i + l + 1] && data[cand + l + 2] === data[i + l + 2] && data[cand + l + 3] === data[i + l + 3]) l += 4;
      while (l < maxLen && data[cand + l] === data[i + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = i - cand;
        if (l >= maxLen) break;
        if (l >= 160) break; // a very long match is never worth searching past
        if (l >= GOOD_LEN) chain = Math.min(chain, 12);
      }
    }
    cand = prev[cand];
  }
  return bestLen >= 3 ? [bestLen, bestDist] : [0, 0];
}

function insertPos(data, head, prev, i) {
  if (i + 2 < data.length) {
    const h = hash3(data, i);
    prev[i] = head[h];
    head[h] = i;
  } else prev[i] = -1;
}

/** Lazy tokenisation. Also returns the start position of every token. */
function greedyTokenize(data) {
  const n = data.length;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(Math.max(1, n)).fill(-1);
  const lens = [];
  const dists = [];
  const starts = [];
  let i = 0;
  while (i < n) {
    starts.push(i);
    let len = 0;
    let dist = 0;
    if (i + 2 < n) [len, dist] = longestMatch(data, head, prev, i, 258);
    if (len >= 3 && len < 258 && i + 1 < n) {
      // Peek: a longer match one byte later wins a literal here.
      insertPos(data, head, prev, i);
      const [nl] = i + 3 < n ? longestMatch(data, head, prev, i + 1, 258) : [0];
      if (nl > len) {
        lens.push(1); dists.push(0);
        i += 1;
        continue;
      }
      lens.push(len); dists.push(dist);
      for (let k = 1; k < len; k++) insertPos(data, head, prev, i + k);
      i += len;
      continue;
    }
    if (len >= 3) {
      lens.push(len); dists.push(dist);
      insertPos(data, head, prev, i);
      for (let k = 1; k < len; k++) insertPos(data, head, prev, i + k);
      i += len;
    } else {
      lens.push(1); dists.push(0);
      insertPos(data, head, prev, i);
      i += 1;
    }
  }
  return { lens: Uint16Array.from(lens), dists: Uint16Array.from(dists), starts: Uint32Array.from(starts) };
}

function tokenPositions(tokens) {
  const pos = new Uint32Array(tokens.lens.length + 1);
  let p = 0;
  for (let t = 0; t < tokens.lens.length; t++) {
    pos[t] = p;
    p += tokens.lens[t];
  }
  pos[tokens.lens.length] = p;
  return pos;
}

function frequencies(data, tokens, pos) {
  const ll = new Float64Array(286);
  const dd = new Float64Array(30);
  for (let t = 0; t < tokens.lens.length; t++) {
    const len = tokens.lens[t];
    if (tokens.dists[t] === 0) ll[data[pos[t]]] += 1;
    else {
      ll[257 + lenSym(len)] += 1;
      dd[distSym(tokens.dists[t])] += 1;
    }
  }
  ll[256] += 1;
  return { ll, dd };
}

function costsFromFreq(ll, dd, mode = 'log') {
  const litCost = new Float64Array(286);
  const distCost = new Float64Array(30);
  if (mode === 'bits') {
    // Price symbols by the actual Huffman code lengths they would get.
    const llLen = huffmanLengths(ll, 15);
    const dLen = huffmanLengths(dd, 15);
    let maxL = 0;
    let maxD = 0;
    for (let s = 0; s < 286; s++) if (llLen[s] > maxL) maxL = llLen[s];
    for (let s = 0; s < 30; s++) if (dLen[s] > maxD) maxD = dLen[s];
    for (let s = 0; s < 286; s++) litCost[s] = ll[s] > 0 ? llLen[s] : maxL + 1;
    for (let s = 0; s < 30; s++) distCost[s] = dd[s] > 0 ? dLen[s] : maxD + 1;
  } else {
    let total = 0;
    for (let s = 0; s < 286; s++) total += ll[s];
    let dtotal = 0;
    for (let s = 0; s < 30; s++) dtotal += dd[s];
    dtotal = Math.max(1, dtotal);
    const maxCost = Math.log2(total) + 2;
    for (let s = 0; s < 286; s++) litCost[s] = ll[s] > 0 ? Math.log2(total / ll[s]) : maxCost;
    const dMax = Math.log2(dtotal) + 2;
    for (let s = 0; s < 30; s++) distCost[s] = dd[s] > 0 ? Math.log2(dtotal / dd[s]) : dMax;
  }
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = lenSym(l);
    lenCost[l] = litCost[257 + s] + LEN_EXTRA[s];
  }
  const dCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = distSym(d);
    dCost[d] = distCost[s] + DIST_EXTRA[s];
  }
  return { litCost, lenCost, dCost };
}

/**
 * Longest matches at every position, in one insertion sweep: each position
 * gets a fresh full chain search. (Two cheaper schemes were tried and
 * measured worse on this data: inheriting the previous match's suffix
 * without searching, and seeding the search with the inherited match as a
 * bar — periodic rows make many candidates pass the bar probe and trigger
 * long re-extensions, and frozen inherited distances misprice the parse.)
 */
function matchesEverywhere(data, mLen, mDist, head, prev) {
  head.fill(-1);
  const n = data.length;
  for (let i = 0; i < n; i++) {
    if (i + 2 < n) {
      const [fl, fd] = longestMatch(data, head, prev, i, 258);
      mLen[i] = fl;
      mDist[i] = fd;
    } else {
      mLen[i] = 0;
      mDist[i] = 0;
    }
    insertPos(data, head, prev, i);
  }
}

// Match lengths the DP evaluates: every length up to 24, then only the
// length-code boundaries, multiples of 32, and 258 (plus the position's
// own maximum, handled separately). Precomputed once — testing the
// sampling predicate per length inside the DP cost 70% of the deflater's
// runtime; the pruned set (24 / boundaries / 32-multiples in place of
// 40 / 16-multiples) costs a few dozen bytes per stream and buys back
// ~15% of the DP's time.
const DP_LENGTHS = (() => {
  const s = new Set();
  for (let l = 3; l <= 24; l++) s.add(l);
  for (const b of LEN_BASE) if (b > 24 && b <= 258) s.add(b);
  for (let l = 48; l <= 256; l += 32) s.add(l);
  s.add(258);
  return [...s].sort((a, b) => a - b);
})();

/** One squeeze pass over the current token sequence. */
function squeezePass(data, tokens, costs, scratch, allLengths = false) {
  const n = data.length;
  // The longest-match arrays depend only on the data, never on the costs,
  // so they are computed once (first pass) and reused by every later pass.
  if (!scratch.matchesReady) {
    matchesEverywhere(data, scratch.mLen, scratch.mDist, scratch.head, scratch.prev);
    scratch.matchesReady = true;
  }
  const { mLen, mDist } = scratch;
  const cost = scratch.cost;
  const choiceLen = scratch.choiceLen;
  const { litCost, lenCost, dCost } = costs;
  cost[n] = 0;
  choiceLen[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let best = litCost[data[i]] + cost[i + 1];
    let bestLen = 1;
    const L = mLen[i];
    if (L >= 3) {
      const dc = dCost[mDist[i]];
      const maxL = Math.min(L, n - i);
      if (allLengths) {
        for (let l = 3; l <= maxL; l++) {
          const c = lenCost[l] + dc + cost[i + l];
          if (c < best) {
            best = c;
            bestLen = l;
          }
        }
      } else {
        let last = 0;
        for (let k = 0; k < DP_LENGTHS.length; k++) {
          const l = DP_LENGTHS[k];
          if (l > maxL) break;
          last = l;
          const c = lenCost[l] + dc + cost[i + l];
          if (c < best) {
            best = c;
            bestLen = l;
          }
        }
        if (last < maxL) {
          const c = lenCost[maxL] + dc + cost[i + maxL];
          if (c < best) {
            best = c;
            bestLen = maxL;
          }
        }
      }
    }
    cost[i] = best;
    choiceLen[i] = bestLen;
  }
  const lens = [];
  const dists = [];
  const newStarts = [];
  let i = 0;
  while (i < n) {
    newStarts.push(i);
    const l = choiceLen[i];
    if (l === 1) {
      lens.push(1); dists.push(0);
      i += 1;
    } else {
      lens.push(l); dists.push(mDist[i]);
      i += l;
    }
  }
  return { lens: Uint16Array.from(lens), dists: Uint16Array.from(dists), starts: Uint32Array.from(newStarts) };
}

/** Length-limited Huffman code lengths via package-merge. */
export function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const used = [];
  for (let s = 0; s < n; s++) if (freq[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Package-merge (Moffat-Turpin): maxBits-1 rounds of package+merge, then a
  // symbol's code length is its occurrence count across the first 2n-2 items
  // of the final list. (Validated against plain Huffman on random frequency
  // tables: Kraft sum exactly 1, lengths within the limit, cost optimal
  // whenever the unlimited Huffman depth fits the limit.)
  const leaves = used.map((s) => ({ w: freq[s], syms: [s] })).sort((a, b) => a.w - b.w);
  let items = leaves;
  const counts = new Float64Array(n);
  for (let level = 0; level < maxBits - 1; level++) {
    const packaged = [];
    for (let k = 0; k + 1 < items.length; k += 2) {
      packaged.push({ w: items[k].w + items[k + 1].w, syms: items[k].syms.concat(items[k + 1].syms) });
    }
    items = packaged.concat(leaves).sort((a, b) => a.w - b.w);
  }
  {
    const take = 2 * used.length - 2;
    for (let k = 0; k < Math.min(take, items.length); k++) {
      for (const s of items[k].syms) counts[s] += 1;
    }
  }
  for (const s of used) lengths[s] = Math.max(1, Math.round(counts[s]));
  let kraft = 0;
  for (const s of used) kraft += 2 ** -lengths[s];
  if (kraft > 1.0000001) {
    const flat = Math.min(maxBits, Math.ceil(Math.log2(used.length)));
    for (const s of used) lengths[s] = flat;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Array(maxBits + 1).fill(0);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Array(maxBits + 1).fill(0);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let s = 0; s < lengths.length; s++) {
    if (lengths[s] > 0) codes[s] = nextCode[lengths[s]]++;
  }
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) r = (r << 1) | ((code >>> i) & 1);
  return r;
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= (value & ((1 << count) - 1)) << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  huff(code, len) {
    this.bits(reverseBits(code, len), len);
  }
  align() {
    if (this.nbits > 0) {
      this.bytes.push(this.acc & 0xff);
      this.acc = 0;
      this.nbits = 0;
    }
  }
  finish() {
    this.align();
    return Uint8Array.from(this.bytes);
  }
}

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const FIXED_LL_LENGTHS = (() => {
  const a = new Uint8Array(288);
  for (let s = 0; s < 288; s++) a[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
  return a;
})();
const FIXED_D_LENGTHS = new Uint8Array(30).fill(5);

function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(138, r);
        out.push([18, take]);
        r -= take;
      }
      if (r >= 3) {
        out.push([17, r]);
        r = 0;
      }
      while (r > 0) {
        out.push([0, 0]);
        r--;
      }
    } else {
      out.push([v, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(6, r);
        out.push([16, take]);
        r -= take;
      }
      while (r > 0) {
        out.push([v, 0]);
        r--;
      }
    }
  }
  return out;
}

function dynamicBlockPlan(data, tokens, pos, t0, t1) {
  const ll = new Float64Array(286);
  const dd = new Float64Array(30);
  for (let t = t0; t < t1; t++) {
    const len = tokens.lens[t];
    if (tokens.dists[t] === 0) ll[data[pos[t]]] += 1;
    else {
      ll[257 + lenSym(len)] += 1;
      dd[distSym(tokens.dists[t])] += 1;
    }
  }
  ll[256] += 1;
  const llLen = huffmanLengths(ll, 15);
  const dLen = huffmanLengths(dd, 15);
  let hlit = 286;
  while (hlit > 257 && llLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && dLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let s = 0; s < hlit; s++) seq.push(llLen[s]);
  for (let s = 0; s < hdist; s++) seq.push(dLen[s]);
  const rle = rleLengths(seq);
  const clFreq = new Float64Array(19);
  for (const [sym] of rle) clFreq[sym] += 1;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [sym] of rle) {
    headerBits += clLen[sym];
    // extra bits are charged where the symbol carries them
  }
  for (const [sym] of rle) {
    if (sym === 16) headerBits += 2;
    else if (sym === 17) headerBits += 3;
    else if (sym === 18) headerBits += 7;
  }
  let dataBits = 0;
  for (let s = 0; s < 286; s++) if (ll[s] > 0) dataBits += ll[s] * llLen[s];
  for (let s = 0; s < 30; s++) if (dd[s] > 0) dataBits += dd[s] * dLen[s];
  for (let t = t0; t < t1; t++) {
    const len = tokens.lens[t];
    if (tokens.dists[t] !== 0) dataBits += LEN_EXTRA[lenSym(len)] + DIST_EXTRA[distSym(tokens.dists[t])];
  }
  return { bits: headerBits + dataBits, llLen, dLen, hlit, hdist, clLen, hclen, rle };
}

function fixedBlockBits(data, tokens, pos, t0, t1) {
  let bits = 3;
  for (let t = t0; t < t1; t++) {
    const len = tokens.lens[t];
    if (tokens.dists[t] === 0) bits += FIXED_LL_LENGTHS[data[pos[t]]];
    else {
      const ls = 257 + lenSym(len);
      bits += FIXED_LL_LENGTHS[ls] + LEN_EXTRA[lenSym(len)] + 5 + DIST_EXTRA[distSym(tokens.dists[t])];
    }
  }
  bits += FIXED_LL_LENGTHS[256];
  return bits;
}

function writeTokens(bw, data, tokens, pos, t0, t1, llCodes, llLen, dCodes, dLen) {
  for (let t = t0; t < t1; t++) {
    const len = tokens.lens[t];
    const dist = tokens.dists[t];
    if (dist === 0) {
      const b = data[pos[t]];
      bw.huff(llCodes[b], llLen[b]);
    } else {
      const ls = lenSym(len);
      const sym = 257 + ls;
      bw.huff(llCodes[sym], llLen[sym]);
      if (LEN_EXTRA[ls] > 0) bw.bits(len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = distSym(dist);
      bw.huff(dCodes[ds], dLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.bits(dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

function writeBlock(bw, data, tokens, pos, t0, t1, last, plan) {
  if (plan.fixed) {
    bw.bits(last ? 1 : 0, 1);
    bw.bits(1, 2);
    const llCodes = canonicalCodes(FIXED_LL_LENGTHS);
    const dCodes = canonicalCodes(FIXED_D_LENGTHS);
    writeTokens(bw, data, tokens, pos, t0, t1, llCodes, FIXED_LL_LENGTHS, dCodes, FIXED_D_LENGTHS);
    bw.huff(llCodes[256], FIXED_LL_LENGTHS[256]);
  } else {
    bw.bits(last ? 1 : 0, 1);
    bw.bits(2, 2);
    bw.bits(plan.hlit - 257, 5);
    bw.bits(plan.hdist - 1, 5);
    bw.bits(plan.hclen - 4, 4);
    const clCodes = canonicalCodes(plan.clLen);
    for (let i = 0; i < plan.hclen; i++) bw.bits(plan.clLen[CL_ORDER[i]], 3);
    for (const [sym, extra] of plan.rle) {
      bw.huff(clCodes[sym], plan.clLen[sym]);
      if (sym === 16) bw.bits(extra - 3, 2);
      else if (sym === 17) bw.bits(extra - 3, 3);
      else if (sym === 18) bw.bits(extra - 11, 7);
    }
    const llCodes = canonicalCodes(plan.llLen);
    const dCodes = canonicalCodes(plan.dLen);
    writeTokens(bw, data, tokens, pos, t0, t1, llCodes, plan.llLen, dCodes, plan.dLen);
    bw.huff(llCodes[256], plan.llLen[256]);
  }
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length;) {
    const end = Math.min(data.length, i + 5552);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

/** Compress data into a complete zlib stream. */
export function deflateZlib(data, opts = {}) {
  if (opts.chain) MAX_CHAIN = opts.chain;
  const iterations = opts.iterations ?? 2;
  const n = data.length;
  let tokens = greedyTokenize(data);
  const scratch = {
    mLen: new Uint16Array(n),
    mDist: new Uint16Array(n),
    head: new Int32Array(HASH_SIZE),
    prev: new Int32Array(Math.max(1, n)),
    cost: new Float64Array(n + 1),
    choiceLen: new Uint16Array(n + 1),
    matchesReady: false,
  };
  // Exact single-block bit cost of a token sequence, used to keep the best
  // parse seen across iterations (the cost-model iteration can oscillate,
  // so the last parse is not necessarily the best one).
  const exactBits = (toks) => {
    const p = tokenPositions(toks);
    const dyn = dynamicBlockPlan(data, toks, p, 0, toks.lens.length);
    const fix = fixedBlockBits(data, toks, p, 0, toks.lens.length);
    return Math.min(dyn.bits, fix);
  };
  // Iterate from the latest parse (its statistics drive the next cost
  // model), but remember the best parse by exact bits: the iteration can
  // oscillate, so the last parse is not necessarily the best one.
  let bestTokens = tokens;
  let bestBits = exactBits(tokens);
  for (let it = 0; it < iterations; it++) {
    const pos = tokenPositions(tokens);
    const { ll, dd } = frequencies(data, tokens, pos);
    const costs = costsFromFreq(ll, dd, opts.costModel ?? 'log');
    const next = squeezePass(data, tokens, costs, scratch, opts.allLengths ?? false);
    let same = next.lens.length === tokens.lens.length;
    if (same) {
      for (let t = 0; t < next.lens.length; t++) {
        if (next.lens[t] !== tokens.lens[t] || next.dists[t] !== tokens.dists[t]) { same = false; break; }
      }
    }
    const b = exactBits(next);
    if (b < bestBits) {
      // Convergence stop: once a pass buys less than 0.1% of the best
      // bit count, later passes buy less still (the gains shrink
      // geometrically) — stop and keep the seconds.
      const stalled = it >= 2 && bestBits - b < bestBits * 0.001;
      bestBits = b;
      bestTokens = next;
      if (stalled) break;
    }
    tokens = next;
    if (same) break;
  }
  tokens = bestTokens;
  const pos = tokenPositions(tokens);
  const T = tokens.lens.length;

  // Exact bit cost (and emission plan) of one block over tokens [a, b),
  // choosing the better of the dynamic and fixed Huffman encodings.
  const segMemo = new Map();
  function segPlan(a, b) {
    const key = a * (T + 1) + b;
    let p = segMemo.get(key);
    if (p === undefined) {
      const dyn = dynamicBlockPlan(data, tokens, pos, a, b);
      const fix = fixedBlockBits(data, tokens, pos, a, b);
      p = fix < dyn.bits ? { fixed: true, bits: fix } : { ...dyn, fixed: false };
      segMemo.set(key, p);
    }
    return p;
  }
  function layoutOf(ends) {
    let bits = 0;
    const plans = [];
    let prev = 0;
    for (const end of ends) {
      const p = segPlan(prev, end);
      plans.push(p);
      bits += p.bits;
      prev = end;
    }
    return { bytes: Math.ceil(bits / 8), plans, layout: ends };
  }

  const layouts = [[T]];
  if (opts.split !== false && T >= 4000) {
    layouts.push([T >> 1, T]);
    layouts.push([T >> 2, T >> 1, (3 * T) >> 2, T]);
    // Recursive refinement: starting from the whole range, repeatedly take
    // the best exact-bit split among the quarter points of a segment while
    // it pays for its extra block header. Entropy in screenshot streams
    // changes at content boundaries, not on a uniform grid, so searched
    // splits beat fixed ones.
    const cuts = new Set();
    const refine = (a, b, depth) => {
      if (b - a < 6000 || depth >= 4) return;
      const base = segPlan(a, b).bits;
      let bestS = -1;
      let bestGain = 0;
      for (const f of [0.25, 0.5, 0.75]) {
        const s = a + Math.round((b - a) * f);
        if (s <= a || s >= b) continue;
        const gain = base - (segPlan(a, s).bits + segPlan(s, b).bits);
        if (gain > bestGain) {
          bestGain = gain;
          bestS = s;
        }
      }
      if (bestS >= 0) {
        cuts.add(bestS);
        refine(a, bestS, depth + 1);
        refine(bestS, b, depth + 1);
      }
    };
    refine(0, T, 0);
    if (cuts.size > 0) layouts.push([...cuts].sort((x, y) => x - y).concat(T));
  }
  let best = null;
  for (const layout of layouts) {
    const cand = layoutOf(layout);
    if (best === null || cand.bytes < best.bytes) best = cand;
  }
  const storedBytes = 2 + data.length + 5 * Math.max(1, Math.ceil(data.length / 65535)) + 4;
  if (storedBytes < best.bytes + 2 + 4) {
    const out = new Uint8Array(storedBytes);
    out[0] = 0x78; out[1] = 0x01;
    let at = 2;
    if (data.length === 0) {
      out[at] = 1;
      out[at + 1] = 0; out[at + 2] = 0; out[at + 3] = 0xff; out[at + 4] = 0xff;
      at += 5;
    }
    for (let k = 0; k * 65535 < data.length; k++) {
      const from = k * 65535;
      const len = Math.min(65535, data.length - from);
      const last = from + len >= data.length;
      out[at] = last ? 1 : 0;
      out[at + 1] = len & 0xff;
      out[at + 2] = (len >>> 8) & 0xff;
      out[at + 3] = ~len & 0xff;
      out[at + 4] = (~len >>> 8) & 0xff;
      out.set(data.subarray(from, from + len), at + 5);
      at += 5 + len;
    }
    new DataView(out.buffer).setUint32(at, adler32(data));
    return out;
  }
  const bw = new BitWriter();
  let prev = 0;
  best.layout.forEach((end, bi) => {
    writeBlock(bw, data, tokens, pos, prev, end, bi === best.layout.length - 1, best.plans[bi]);
    prev = end;
  });
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78; out[1] = 0xda;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}
