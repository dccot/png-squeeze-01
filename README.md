# png-squeeze-01 — Squeeze Play

A lossless PNG re-encoder for the make.fun objective contest
**png-squeeze-01-run-20261127** ("Squeeze screenshots into the smallest PNG").
It reads each screenshot from `/input/<id>/image.png` and writes a PNG that
decodes to the exact same RGBA pixels — including the RGB of fully
transparent pixels — at the smallest size it can manage. Pure Node.js
built-ins, no dependencies, deterministic (two runs byte-identical).

## How it works

For every image the program enumerates every lossless PNG representation
that can hold it, and keeps the smallest finished file:

- **Forms** (`pnglib.mjs`): palette (colour type 3) with three entry
  orderings — by frequency, by luminance, and by a greedy nearest-neighbour
  path through RGB space so neighbouring indices are similar colours —
  plus grey / grey+alpha (0/4), RGB / RGBA (2/6), and tRNS-keyed forms when
  exactly one colour is transparent and everything else is opaque.
- **Filters**: each form is filtered with fixed filters and three per-row
  heuristics that share one set of row trials — minimum signed sum,
  fewest distinct adjacent byte pairs, and a byte-entropy choice whose
  cost table is built from the minsum stream (with a second round on
  single-byte data).
- **Screening**: candidates are weighed (deflate size + PLTE/tRNS chunk
  overhead) with zlib; the winner is then encoded at full strength twice —
  once by zlib level 9 and once by this entry's own DEFLATE — and the
  smaller stream is written.

## The DEFLATE (`deflate.mjs`)

A from-scratch optimal-parsing compressor producing a complete zlib stream:

- hash-chain match finder with good-match leashes;
- a backward dynamic-programming parse priced by the previous parse's
  actual Huffman code lengths, iterated, keeping the best parse by exact
  bit count (the iteration can oscillate, so the last parse is not
  trusted blindly);
- the longest-match table is computed once and reused across iterations;
- length-limited Huffman codes via package-merge;
- the exact-bit choice among dynamic / fixed / stored encodings, with
  block layouts searched beyond fixed splits: a recursive refinement
  tries quarter-point splits of each segment and keeps the ones that pay
  for their extra block header.

Effort (chain length and iteration count) is a fixed function of the
filtered stream's size, so the whole set stays inside the time wall on
any machine and the output never depends on the clock.

## Local result

On the kit's practice set: **726,228 points** (house baseline fixed-paeth:
420,399; the kit's scale compressor: 666,661), all 8 instances exact,
~31 s for the set on one local core. (The first submitted revision ran
the deflater harder — longer chains, more re-parse passes, level-9
screening — and scored 727,924 locally in ~44 s, but that timed out in
the grader's sandbox; the shipped configuration trades 0.2% of score
for a 1.9x time margin: pruned DP candidate lengths, a convergence
stop on the re-parse passes, shorter chains on the largest streams,
and level-6 screening.)

## Files

- `main.ts` — entry point and per-image pipeline
- `pnglib.mjs` — PNG decode/encode, form analysis, filtering
- `deflate.mjs` — the DEFLATE compressor

## License

MIT — see `LICENSE`.
