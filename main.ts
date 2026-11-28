// png-squeeze-01: squeeze screenshots into the smallest PNG, losslessly.
//
// For every instance: decode the stored RGBA screenshot, enumerate every
// lossless PNG representation that can hold it (palette in three entry
// orders, grey / grey+alpha, RGB / RGBA, tRNS-keyed forms), filter each with
// fixed filters and three per-row heuristics, screen the candidates with
// zlib, then write the winner with this entry's own optimal-parsing
// DEFLATE (deflate.mjs) whenever it beats zlib's best stream.
// The program is deterministic: every choice is a function of the input
// bytes alone (work is budgeted by data size, never by the clock), so two
// runs write byte-identical outputs.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { decodePng, formsOf, filterStreams, pngOfForm, chunkOverhead } from './pnglib.mjs';
import { deflateZlib } from './deflate.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Filter strategies screened per form. Palette index rows behave unlike
// channel rows (filtering indices only pays with a similarity-sorted
// palette), so the two families get different sets.
const PALETTE_FILTERS = [0, 'minsum', 'wentropy'];
const CHANNEL_FILTERS = [0, 4, 'minsum', 'pairs', 'wentropy'];

// Deflate effort by filtered-stream size: bigger streams get a shorter
// chain so the whole set stays well inside the wall on the grader's
// single core (the first submission, at roughly 44 s on a fast local
// core, timed out in the sandbox; this configuration targets ~30 s
// locally). A deterministic function of size only.
function effortFor(bytes) {
  if (bytes <= 1258291) return { chain: 512, iterations: 6, costModel: 'bits' };
  if (bytes <= 3000000) return { chain: 256, iterations: 7, costModel: 'bits' };
  return { chain: 192, iterations: 5, costModel: 'bits' };
}

function squeezeImage(rgba, width, height) {
  const forms = formsOf(rgba);
  // Screen every (form, filter) candidate with zlib level 6 and keep the
  // best streams, weighed with their PLTE/tRNS overhead.
  const screened = [];
  for (const form of forms) {
    let choices = form.palette ? PALETTE_FILTERS : CHANNEL_FILTERS;
    // The count-ordered palette is screened unfiltered only: with
    // frequency order, neighbouring indices mean unrelated colours and
    // filtered index rows compress worse in practice.
    if (form.palette && form.order === 'count') choices = [0];
    const streams = filterStreams(form.samples, width, height, form.bpp, choices);
    for (const choice of choices) {
      const data = streams.get(choice);
      // Everything screens at level 6: level 9's ranking is marginally
      // better, but screening a dozen streams per image at 9 cost whole
      // seconds the sandbox run cannot spare. The winner still gets a
      // full level-9 encoding below as its floor.
      const stream = deflateSync(data, { level: 6 });
      screened.push({ form, data, size: stream.length + chunkOverhead(form) });
    }
  }
  screened.sort((a, b) => a.size - b.size);
  const best = screened[0];
  // The winner gets two full-strength encodings; the smaller wins.
  const z9 = deflateSync(best.data, { level: 9 });
  let winner = { form: best.form, stream: z9, size: z9.length + chunkOverhead(best.form) };
  const mine = deflateZlib(best.data, effortFor(best.data.length));
  if (mine.length + chunkOverhead(best.form) < winner.size) {
    winner = { form: best.form, stream: mine, size: mine.length + chunkOverhead(best.form) };
  }
  return pngOfForm(width, height, winner.form, winner.stream);
}

for (const id of readdirSync(I).sort()) {
  const input = new Uint8Array(readFileSync(join(I, id, 'image.png')));
  const image = decodePng(input);
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeezeImage(image.rgba, image.width, image.height));
}
