# png-squeeze-01-run-20261127

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ruri08219/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ruri08219/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG re-encoder that squeezes 1280×720 RGBA screenshots into the
smallest PNG it can, for make.fun's "Squeeze screenshots into the smallest
PNG, 27 November 2026" bounty ($100 in USDC).

## What it does

`main.ts` (Node 22, standard library only) answers a set of 8 instances in
one run, inside the 60-second wall. For each screenshot it:

1. Decodes the stored input PNG (inflate + unfilter).
2. Analyses the image: opaque? grey? how many distinct colours (≤256
   means a palette form)? A single fully-transparent colour no opaque
   pixel uses becomes a tRNS key instead of an alpha channel.
3. Screens every lossless form the rules allow — palette by count and by
   luminance, grey / grey+alpha / RGB / RGBA — each with fixed, min-sum,
   fewest-pairs and brute-force per-row filter choices, keeping the
   smallest by real zlib size at level 6.
4. Re-compresses the winner with zlib level 9 (several level/memLevel/
   strategy settings) and with a built-in optimal-parsing deflate
   (lazy match search, then a dynamic-programming optimal parse per
   128 KiB block with dynamic Huffman codes), keeping whichever stream
   is smaller. Every custom stream is verified by inflating it before use.
5. Writes a strict PNG: bit depth 8, non-interlaced, colour types
   0/2/3/4/6 only, chunks IHDR/PLTE/tRNS/IDAT/IEND only, correct CRCs,
   one zlib stream in IDAT.

No clock, no randomness, no environment reads: two runs write
byte-identical files.

## Practice-set score (kit grade-local, 27 Nov 2026)

**709,997** of 1,000,000 — 8/8 instances answered, passed 1, deterministic
(L1 regrade reproduced byte for byte). Per instance: i001 718,370;
i002 705,539; i003 676,059; i004 713,859; i005 742,251; i006 707,868;
i007 701,871; i008 714,158. The house baseline (fixed-paeth) scores
420,399 on the same set; the scale compressor scores 666,670 by
construction. Local run time ~25 s for the set of 8.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png`, writes `/output/<id>/image.png`
(`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` override the paths).
