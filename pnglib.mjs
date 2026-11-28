// PNG reading/writing and lossless re-representation helpers for png-squeeze-01.
// Written for this entry: a decoder for the contest's PNG subset, the colour
// analysis that picks candidate representations (palette / grey / RGB / RGBA /
// tRNS-keyed), the five PNG filters with three per-row choice heuristics, and
// the chunk writer. Everything here is lossless by construction and verified
// against the kit's checker in this entry's own tests.

import { inflateSync } from 'node:zlib';

export const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
export const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** Assemble a PNG file from [type, data] chunks. */
export function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

export function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

export function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Filter one row of `cur` (stride bytes, bpp bytes a pixel) by `type`. */
export function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/**
 * Decode a PNG of the contest subset (8-bit, non-interlaced, colour types
 * 0/2/3/4/6, chunks IHDR/PLTE/tRNS/IDAT/IEND) to RGBA. Returns
 * { ok, width, height, rgba } or { ok: false, why }.
 */
export function decodePng(bytes) {
  const fail = (why) => ({ ok: false, why });
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) return fail('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (at + 12 > bytes.length) return fail('short chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) return fail('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) return fail('crc');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || data[12] !== 0) return fail('unsupported ihdr');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else return fail('chunk ' + type);
  }
  if (!ended || !header || idat.length === 0) return fail('incomplete');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  let raw;
  try {
    raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  } catch {
    return fail('inflate');
  }
  if (raw.length !== expected) return fail('inflated size');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    else if (ft === 2) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    else if (ft === 3) for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else return fail('filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

/** One pass over the pixels: opacity, greyness, and the colour table (≤256). */
export function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const c = counts.get(key);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, c + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([key, count]) => ({
      rgba: [(key >>> 24) & 0xff, (key >>> 16) & 0xff, (key >>> 8) & 0xff, key & 0xff],
      key,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The single transparent value an image may key through tRNS instead of an
 * alpha channel: every pixel is opaque or exactly this value at alpha 0, and
 * no opaque pixel shares the value. Returns { grey, value } or null.
 */
export function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return { grey, value: key };
}

/** Samples of colour type ct (0, 2, 4 or 6) extracted from RGBA. */
export function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

const lumOf = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];

/**
 * Palette entries in a given order. Non-opaque entries always come first
 * (sorted by alpha) so the tRNS chunk stays short; the opaque tail follows
 * the requested order: 'count' (most frequent first), 'luminance', or
 * 'similarity' (a greedy nearest-neighbour path through RGBA space starting
 * from the most frequent colour, which makes neighbouring indices stand for
 * neighbouring colours so the Sub/Paeth filters predict indices well).
 */
export function paletteOrder(colours, order) {
  const head = colours.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.key - y.key);
  const tail = colours.filter((c) => c.rgba[3] === 255);
  let ordered;
  if (order === 'luminance') {
    ordered = tail.sort((x, y) => lumOf(x) - lumOf(y) || x.key - y.key);
  } else if (order === 'similarity') {
    const rest = new Set(tail);
    ordered = [];
    let cur = null;
    for (const c of tail) if (cur === null || c.count > cur.count) cur = c;
    while (cur !== null) {
      ordered.push(cur);
      rest.delete(cur);
      let next = null;
      let bestD = Infinity;
      for (const c of rest) {
        const dr = c.rgba[0] - cur.rgba[0];
        const dg = c.rgba[1] - cur.rgba[1];
        const db = c.rgba[2] - cur.rgba[2];
        const dist = dr * dr + dg * dg + db * db;
        if (dist < bestD || (dist === bestD && next !== null && c.count > next.count)) {
          bestD = dist;
          next = c;
        }
      }
      cur = next;
    }
  } else {
    ordered = tail.sort((x, y) => y.count - x.count || x.key - y.key);
  }
  return head.concat(ordered);
}

/** Build { plte, trns, indices } for a palette form in the given order. */
export function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(key);
  }
  return { plte, trns, indices };
}

/** All candidate representations of an image (forms), before filtering. */
export function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'similarity']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, order, palette: true });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key.value);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key.value >>> 16) & 0xff, 0, (key.value >>> 8) & 0xff, 0, key.value & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: null, palette: false });
  return forms;
}

/** Signed-magnitude sum of a filtered row (the minimum-sum heuristic's cost). */
export function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * All five filterings of one row, written into trials[0..4], with the Paeth
 * predictor inlined (this is the hot loop of the whole entry).
 */
function filterTrials(cur, prev, bpp, trials) {
  const n = cur.length;
  const t0 = trials[0], t1 = trials[1], t2 = trials[2], t3 = trials[3], t4 = trials[4];
  if (prev === null) {
    for (let i = 0; i < n; i++) {
      const v = cur[i];
      const left = i >= bpp ? cur[i - bpp] : 0;
      t0[i] = v;
      t1[i] = v - left;
      t2[i] = v;
      t3[i] = v - (left >> 1);
      t4[i] = v - left; // Paeth with above=0 picks left
    }
    return;
  }
  for (let i = 0; i < n; i++) {
    const v = cur[i];
    const left = i >= bpp ? cur[i - bpp] : 0;
    const up = prev[i];
    const upLeft = i >= bpp ? prev[i - bpp] : 0;
    t0[i] = v;
    t1[i] = v - left;
    t2[i] = v - up;
    t3[i] = v - ((left + up) >> 1);
    const p = left + up - upLeft;
    const pa = p > left ? p - left : left - p;
    const pb = p > up ? p - up : up - p;
    const pc = p > upLeft ? p - upLeft : upLeft - p;
    t4[i] = v - (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
  }
}

/**
 * Produce several filtered streams of one image in a single pass over the
 * rows: fixed filter types write their trials straight through, and the
 * adaptive heuristics (minsum / pairs / wentropy) share the same trials.
 * wentropy's byte-cost table comes from the minsum stream's histogram
 * (computed in the same pass's first sweep over a minsum pre-pass).
 * Returns a Map from choice to raw stream.
 */
export function filterStreams(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const out = new Map();
  for (const c of choices) out.set(c, new Uint8Array(height * (stride + 1)));
  const adaptive = choices.filter((c) => typeof c !== 'number');
  let byteCost = null;
  if (adaptive.includes('wentropy')) {
    // Pre-pass: minsum stream histogram -> byte costs.
    const ms = filterStreams(samples, width, height, bpp, ['minsum']).get('minsum');
    const hist = new Float64Array(256);
    for (let i = 0; i < ms.length; i++) hist[ms[i]] += 1;
    const total = ms.length;
    byteCost = new Float64Array(256);
    const maxC = Math.log2(total) + 1;
    for (let b = 0; b < 256; b++) byteCost[b] = hist[b] > 0 ? Math.log2(total / hist[b]) : maxC;
  }
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const needTrials = adaptive.length > 0 || choices.some((c) => typeof c === 'number');
    if (needTrials) filterTrials(cur, prev, bpp, trials);
    for (const c of choices) {
      const raw = out.get(c);
      if (typeof c === 'number') {
        raw[at] = c;
        raw.set(trials[c], at + 1);
        continue;
      }
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const row = trials[t];
        let cost;
        if (c === 'minsum') cost = signedSum(row);
        else if (c === 'pairs') {
          stamp++;
          let cnt = 0;
          for (let i = 1; i < row.length; i++) {
            const pair = (row[i - 1] << 8) | row[i];
            if (seen[pair] !== stamp) {
              seen[pair] = stamp;
              cnt++;
            }
          }
          cost = cnt;
        } else {
          let s = 0;
          for (let i = 0; i < row.length; i++) s += byteCost[row[i]];
          cost = s;
        }
        if (cost < best) {
          best = cost;
          type = t;
        }
      }
      raw[at] = type;
      raw.set(trials[type], at + 1);
    }
  }
  if (byteCost !== null && bpp === 1) {
    // Second wentropy round for single-byte data (palette indices, grey):
    // rebuild the byte-cost table from the first round's own stream and
    // choose again. On palette data this measurably beats the first round,
    // whose table comes from a different (minsum) stream.
    const first = out.get('wentropy');
    const hist = new Float64Array(256);
    for (let i = 0; i < first.length; i++) hist[first[i]] += 1;
    const total = first.length;
    const cost2 = new Float64Array(256);
    const maxC = Math.log2(total) + 1;
    for (let b = 0; b < 256; b++) cost2[b] = hist[b] > 0 ? Math.log2(total / hist[b]) : maxC;
    const second = new Uint8Array(first.length);
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      filterTrials(cur, prev, bpp, trials);
      let type = 0;
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        const row = trials[t];
        let s = 0;
        for (let i = 0; i < row.length; i++) s += cost2[row[i]];
        if (s < best) {
          best = s;
          type = t;
        }
      }
      second[at] = type;
      second.set(trials[type], at + 1);
    }
    out.set('wentropy', second);
  }
  return out;
}

/**
 * Filter a whole image. `choice` is a fixed filter type 0..4, or 'minsum',
 * 'pairs' (fewest distinct adjacent byte pairs), or 'wentropy' (cheapest
 * under a byte-cost table built from the minsum stream's histogram, applied
 * in two rounds so the table tracks the chosen stream).
 */
export function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  if (typeof choice === 'number') {
    for (let y = 0; y < height; y++) {
      const at = y * (stride + 1);
      raw[at] = choice;
      filterRow(choice, samples.subarray(y * stride, (y + 1) * stride), y === 0 ? null : samples.subarray((y - 1) * stride, y * stride), bpp, raw.subarray(at + 1, at + 1 + stride));
    }
    return raw;
  }
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  let byteCost = null;
  if (choice === 'wentropy') {
    // Round 1: histogram of the minsum stream.
    const ms = filtered(samples, width, height, bpp, 'minsum');
    const hist = new Float64Array(256);
    for (let i = 0; i < ms.length; i++) hist[ms[i]] += 1;
    const total = ms.length;
    byteCost = new Float64Array(256);
    const maxC = Math.log2(total) + 1;
    for (let b = 0; b < 256; b++) byteCost[b] = hist[b] > 0 ? Math.log2(total / hist[b]) : maxC;
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      let cost;
      if (choice === 'minsum') cost = signedSum(trials[t]);
      else if (choice === 'pairs') {
        stamp++;
        let c = 0;
        const row = trials[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            c++;
          }
        }
        cost = c;
      } else {
        let c = 0;
        const row = trials[t];
        for (let i = 0; i < row.length; i++) c += byteCost[row[i]];
        cost = c;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  if (choice === 'wentropy') {
    // Round 2: rebuild the table from round 1's stream and re-choose rows.
    const hist = new Float64Array(256);
    for (let i = 0; i < raw.length; i++) hist[raw[i]] += 1;
    const total = raw.length;
    const cost2 = new Float64Array(256);
    const maxC = Math.log2(total) + 1;
    for (let b = 0; b < 256; b++) cost2[b] = hist[b] > 0 ? Math.log2(total / hist[b]) : maxC;
    for (let y = 0; y < height; y++) {
      const cur = samples.subarray(y * stride, (y + 1) * stride);
      const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
      const at = y * (stride + 1);
      let type = raw[at];
      let best = Infinity;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trials[t]);
        let c = 0;
        const row = trials[t];
        for (let i = 0; i < row.length; i++) c += cost2[row[i]];
        if (c < best) {
          best = c;
          type = t;
        }
      }
      raw[at] = type;
      raw.set(trials[type], at + 1);
    }
  }
  return raw;
}

/** The PNG file for a form whose IDAT holds the zlib stream `idat`. */
export function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null && form.plte !== undefined) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null && form.trns !== undefined) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

/** Bytes the PLTE/tRNS chunks add to a form's file. */
export function chunkOverhead(form) {
  return (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
}
