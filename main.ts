// png-squeeze-01-run-20261127 — a lossless PNG re-encoder that squeezes
// 1280x720 RGBA screenshots into the smallest PNG it can, inside a 60 s
// wall for a set of 8. Written from the PNG spec and the competition's
// published rules (colour types 0/2/3/4/6, bit depth 8, non-interlaced,
// chunks IHDR/PLTE/tRNS/IDAT/IEND only, one zlib stream).
//
// Strategy, per image:
//   1. Decode the stored input PNG (zlib inflate + unfilter).
//   2. Analyse: opaque? grey? how many distinct colours (<=256 -> palette)?
//      A single fully-transparent colour no opaque pixel uses -> tRNS key.
//   3. Try the lossless forms the rules allow and screen each by real
//      zlib size (level 6), keeping the smallest:
//        - palette by count (filter 0), palette by luminance (0, min-sum,
//          brute-force per-row filter choice);
//        - channel form (grey 0 / grey+alpha 4 / RGB 2 / RGBA 6, or the
//          tRNS-key variant) with min-sum, fewest-pairs and brute-force
//          per-row filter choice.
//      Palette entries go transparent-first so tRNS stays short.
//   4. Re-compress the winner with zlib level 9, trying both the default
//      and the filtered-data strategy, and keep the smaller stream.
//   5. Write the PNG with correct CRCs. No clock, no randomness, no
//      environment reads: two runs write byte-identical files.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
const W = 1280;
const H = 720;

// ---------------------------------------------------------------- CRC32
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf, start, end) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------- PNG out
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  out.set(type, 4);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return d;
}
function pngOf(chunks) {
  let total = SIG.length;
  const parts = chunks.map(([t, d]) => {
    const c = chunk(new TextEncoder().encode(t), d);
    total += c.length;
    return c;
  });
  const out = new Uint8Array(total);
  out.set(SIG, 0);
  let at = SIG.length;
  for (const c of parts) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ---------------------------------------------------------------- PNG in
const CHANS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function decodePng(bytes) {
  if (bytes.length < 8) throw new Error('short file');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIG[i]) throw new Error('bad signature');
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let bitDepth = 8;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset + at, 8);
    const len = dv.getUint32(0);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const d2 = new DataView(data.buffer, data.byteOffset, data.length);
      width = d2.getUint32(0);
      height = d2.getUint32(4);
      bitDepth = data[8];
      colourType = data[9];
      interlace = data[12];
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    at += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0) throw new Error('unsupported bit depth / interlace');
  const bpp = CHANS[colourType];
  if (!bpp) throw new Error('unsupported colour type ' + colourType);
  let total = 0;
  for (const d of idat) total += d.length;
  const z = new Uint8Array(total);
  let p = 0;
  for (const d of idat) {
    z.set(d, p);
    p += d.length;
  }
  const raw = inflateSync(z);
  const stride = width * bpp;
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const row = raw.subarray(rp, rp + stride);
    rp += stride;
    const cur = new Uint8Array(stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const v = row[x];
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + a;
      else if (f === 2) r = v + b;
      else if (f === 3) r = v + ((a + b) >> 1);
      else {
        const pa = b - c;
        const pb = a - c;
        const pc = Math.abs(pa + pb - a);
        const pa2 = Math.abs(pa);
        const pb2 = Math.abs(pb);
        const pr = pa2 <= pb2 && pa2 <= pc ? a : pb2 <= pc ? b : c;
        r = v + pr;
      }
      cur[x] = r & 0xff;
    }
    // Expand the row's samples to RGBA.
    for (let x = 0, s = 0, d = y * width * 4; x < width; x++, s += bpp, d += 4) {
      if (colourType === 6) {
        out[d] = cur[s];
        out[d + 1] = cur[s + 1];
        out[d + 2] = cur[s + 2];
        out[d + 3] = cur[s + 3];
      } else if (colourType === 2) {
        out[d] = cur[s];
        out[d + 1] = cur[s + 1];
        out[d + 2] = cur[s + 2];
        out[d + 3] = 255;
      } else if (colourType === 0) {
        out[d] = out[d + 1] = out[d + 2] = cur[s];
        out[d + 3] = 255;
      } else if (colourType === 4) {
        out[d] = out[d + 1] = out[d + 2] = cur[s];
        out[d + 3] = cur[s + 1];
      } else {
        // palette
        const idx = cur[s] * 3;
        out[d] = plte[idx];
        out[d + 1] = plte[idx + 1];
        out[d + 2] = plte[idx + 2];
        out[d + 3] = trns && idx / 3 < trns.length ? trns[idx / 3] : 255;
      }
    }
    prev = cur;
  }
  return { rgba: out, width, height };
}

// ---------------------------------------------------------------- filters
function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}
// Filter one row of `cur` (stride bytes) against `prev` (null on row 0)
// with filter `t` into `out` (stride bytes). bpp = bytes per pixel.
function filterRow(t, cur, prev, bpp, out) {
  const n = cur.length;
  if (t === 0) {
    out.set(cur);
    return;
  }
  for (let x = 0; x < n; x++) {
    const a = x >= bpp ? cur[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = prev && x >= bpp ? prev[x - bpp] : 0;
    let v;
    if (t === 1) v = cur[x] - a;
    else if (t === 2) v = cur[x] - b;
    else if (t === 3) v = cur[x] - ((a + b) >> 1);
    else v = cur[x] - paethPredictor(a, b, c);
    out[x] = v & 0xff;
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const key = ((r * 256 + g) * 256 + b) * 256 + a;
      const k = counts.get(key);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, 1);
      } else counts.set(key, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [];
    for (const [key, count] of counts) {
      const a = key % 256;
      const b = Math.floor(key / 256) % 256;
      const g = Math.floor(key / 65536) % 256;
      const r = Math.floor(key / 16777216) % 256;
      colours.push({ r, g, b, a, key, count });
    }
  }
  return { opaque, grey, colours };
}
// One fully-transparent colour (grey value or RGB) that no opaque pixel
// uses, so the alpha channel can be replaced by a tRNS key. Null otherwise.
function transparentKey(rgba, grey) {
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
  return key;
}

function samplesOf(rgba, ct) {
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

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0;
    const tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.key, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = ((rgba[d] * 256 + rgba[d + 1]) * 256 + rgba[d + 2]) * 256 + rgba[d + 3];
    indices[i] = index.get(key);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

function channelForm(rgba, grey, opaque) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) {
      trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
    }
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  return { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns };
}

// ------------------------------------------------------- filter screening
const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = { level: 6, memLevel: 8 };

// Build the filtered byte stream of `samples` under `choice`:
// a fixed filter 0-4, or 'minsum' (lowest signed-byte sum per row),
// 'pairs' (fewest distinct adjacent byte pairs per row) or 'brute'
// (per row, the filter whose level-4 deflate after the previous 32 KiB
// of filtered output is smallest).
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Screen every form/filter choice at zlib level 6; return the two best
// (the runner-up gets a second chance at the final squeeze, since the
// level-6 ranking and the level-9 ranking do not always agree).
function screen(rgba, width, height) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ form: paletteForm(rgba, colours, 'count'), filters: [0] });
    forms.push({ form: paletteForm(rgba, colours, 'luminance'), filters: [0, 'minsum', 'brute'] });
    if (grey) {
      forms.push({ form: channelForm(rgba, grey, opaque), filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
    }
  } else {
    forms.push({ form: channelForm(rgba, grey, opaque), filters: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'] });
  }
  let best = null;
  let second = null;
  for (const { form, filters } of forms) {
    const chunks = chunkBytes(form);
    for (const choice of filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      const cand = { form, data, bytes, choice };
      if (best === null || bytes < best.bytes) {
        second = best;
        best = cand;
      } else if (second === null || bytes < second.bytes) {
        second = cand;
      }
    }
  }
  return [best, second];
}

// The final squeeze tries several zlib settings on a candidate's filtered
// data and keeps the smallest stream. (memLevel 9 is NOT always better
// than 8 on this data — measured on the practice set, level 9 / mem 9
// wrote MORE bytes than level 6 / mem 8 on two images — so try both.)
const FINAL_SETTINGS = [
  { level: 9, memLevel: 8, strategy: 0 },
  { level: 9, memLevel: 8, strategy: 1 },
  { level: 9, memLevel: 9, strategy: 0 },
  { level: 6, memLevel: 8, strategy: 0 },
];

// ------------------------------------------- custom DEFLATE (optimal-parse lite)
// A second deflate encoder, written from RFC 1951: lazy tokenize to seed
// Huffman lengths, then one optimal-parse dynamic-programming pass per
// 128 KiB block (costs include length/distance extra bits), emitting
// dynamic-Huffman blocks. It beats zlib level 9 on some images and loses
// on others, so encodeImage keeps whichever stream is smaller, and every
// custom stream is verified by inflating it before use. Deterministic:
// fixed iteration counts, no clock, no randomness.
//
// Length/distance tables (RFC 1951).
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXT = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXT = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const LEN_BOUNDS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

function lenSymbol(len) {
  for (let s = 0; s < 29; s++) {
    const max = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXT[s]) - 1;
    if (len <= max) return s;
  }
  return 28;
}
function distSymbol(dist) {
  for (let s = 0; s < 30; s++) {
    const max = DIST_BASE[s] + (1 << DIST_EXT[s]) - 1;
    if (dist <= max) return s;
  }
  return 29;
}

// Huffman code lengths from symbol frequencies (max maxBits bits).
// The overflow fix follows zlib's gen_bitlen: it counts EVERY non-root
// node (leaf or internal) deeper than maxBits toward overflow — counting
// leaves alone under-counts and leaves the code over-subscribed (invalid).
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  const nz = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) nz.push(i);
  if (nz.length === 0) return lengths;
  if (nz.length === 1) {
    lengths[nz[0]] = 1;
    lengths[nz[0] === 0 ? 1 : 0] = 1;
    return lengths;
  }
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p].f <= heap[i].f) break;
      const t = heap[p];
      heap[p] = heap[i];
      heap[i] = t;
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === i) break;
        const t = heap[m];
        heap[m] = heap[i];
        heap[i] = t;
        i = m;
      }
    }
    return top;
  };
  for (const s of nz) push({ f: freq[s], sym: s, left: null, right: null });
  while (heap.length > 1) {
    const a = pop();
    const b = pop();
    push({ f: a.f + b.f, sym: -1, left: a, right: b });
  }
  const tree = pop();
  const depth = new Uint8Array(n);
  let nodeOverflow = 0;
  const walk = (node, d) => {
    if (node.sym >= 0) {
      depth[node.sym] = d;
      return;
    }
    if (d > maxBits) nodeOverflow++;
    walk(node.left, d + 1);
    walk(node.right, d + 1);
  };
  walk(tree, 0);
  const blCount = new Uint32Array(maxBits + 1);
  let overflow = nodeOverflow;
  for (const s of nz) {
    let d = depth[s];
    if (d === 0) d = 1;
    if (d > maxBits) {
      overflow++;
      d = maxBits;
    }
    blCount[d]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits] -= 1;
    blCount[bits + 1] += 2;
    blCount[maxBits] -= 1;
    overflow -= 2;
  }
  const order = [...nz].sort((a, b) => freq[b] - freq[a] || a - b);
  let k = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    for (let j = 0; j < blCount[bits]; j++) lengths[order[k++]] = bits;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const blCount = new Uint32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Uint32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Uint32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, maxBits };
}

// LSB-first bit writer.
class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeHuff(code, len) {
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

function adler32(data) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const OPT_MAX_CHAIN = 32;
const OPT_BLOCK = 131072;

function optHash3(d, i) {
  return ((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) & 0x7fff;
}
function optNewChains(n) {
  return { head: new Int32Array(32768).fill(-1), prev: new Int32Array(n).fill(-1) };
}
function optInsertPos(data, i, chains) {
  if (i + 2 >= data.length) return;
  const h = optHash3(data, i);
  chains.prev[i] = chains.head[h];
  chains.head[h] = i;
}
// Longest match at pos; chains hold only positions < pos.
// Returns [len, dist, firstLen, firstDist] (first = most recent candidate).
function optLongestMatch(data, pos, maxLen, chains) {
  const n = data.length;
  if (pos + 2 >= n) return [0, 0, 0, 0];
  const h = optHash3(data, pos);
  let bestLen = 2;
  let bestDist = 0;
  let firstLen = 0;
  let firstDist = 0;
  let steps = 0;
  let p = chains.head[h];
  while (p >= 0 && steps < OPT_MAX_CHAIN) {
    const dist = pos - p;
    if (dist > 32768 || dist <= 0) break;
    let len = 0;
    const cap = Math.min(maxLen, n - pos);
    while (len < cap && data[p + len] === data[pos + len]) len++;
    if (steps === 0) {
      firstLen = len;
      firstDist = dist;
    }
    if (len > bestLen) {
      bestLen = len;
      bestDist = dist;
      if (len >= 64) break;
    }
    p = chains.prev[p];
    steps++;
  }
  return [bestLen, bestDist, firstLen, firstDist];
}

// One dynamic-Huffman block for the token list.
function optEmitBlock(writer, tokens, litLen, distLen, isFinal) {
  writer.write(isFinal ? 1 : 0, 1);
  writer.write(2, 2);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        seq.push([18, take - 11, 7]);
        r -= take;
      }
      if (r >= 3) {
        seq.push([17, r - 3, 3]);
        r = 0;
      }
      while (r > 0) {
        seq.push([0, 0, 0]);
        r--;
      }
    } else {
      seq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        seq.push([16, take - 3, 2]);
        r -= take;
      }
      while (r > 0) {
        seq.push([v, 0, 0]);
        r--;
      }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = buildLengths(clFreq, 7);
  const { codes: clCode } = canonicalCodes(clLen);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  writer.write(hlit - 257, 5);
  writer.write(hdist - 1, 5);
  writer.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) writer.write(clLen[ORDER[k]], 3);
  for (const [s, extra, ebits] of seq) {
    writer.writeHuff(clCode[s], clLen[s]);
    if (ebits > 0) writer.write(extra, ebits);
  }
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  for (const t of tokens) {
    writer.writeHuff(litCode[t.lit], litLen[t.lit]);
    if (t.dist > 0) {
      const ls = t.lit - 257;
      if (LEN_EXT[ls] > 0) writer.write(t.len - LEN_BASE[ls], LEN_EXT[ls]);
      const ds = distSymbol(t.dist);
      writer.writeHuff(distCode[ds], distLen[ds]);
      if (DIST_EXT[ds] > 0) writer.write(t.dist - DIST_BASE[ds], DIST_EXT[ds]);
    }
  }
  writer.writeHuff(litCode[256], litLen[256]);
}

// The custom deflate: a full zlib stream (0x78 0xDA header + adler32) of
// `data`, or null when the input is empty. One optimal-parse pass.
function deflateOptimal(data) {
  const n = data.length;
  if (n === 0) return null;
  // Pass A: lazy tokenize for initial frequencies. A symbol with zero
  // frequency gets code length 0, which the DP would read as a FREE token,
  // so the cost model uses pseudocounts (every symbol +1); the emitted
  // code is built from raw counts instead.
  const withPseudo = (f) => {
    const g = new Uint32Array(f.length);
    for (let i = 0; i < f.length; i++) g[i] = f[i] + 1;
    return g;
  };
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  {
    const chains = optNewChains(n);
    let pos = 0;
    while (pos < n) {
      const [len0, dist0] = optLongestMatch(data, pos, Math.min(258, n - pos), chains);
      optInsertPos(data, pos, chains);
      if (len0 >= 3) {
        const [len1] = pos + 1 < n ? optLongestMatch(data, pos + 1, Math.min(258, n - pos - 1), chains) : [0, 0];
        if (len1 > len0) {
          litFreq[data[pos]]++;
          pos++;
          continue;
        }
        litFreq[257 + lenSymbol(len0)]++;
        distFreq[distSymbol(dist0)]++;
        for (let k = 1; k < len0; k++) optInsertPos(data, pos + k, chains);
        pos += len0;
      } else {
        litFreq[data[pos]]++;
        pos++;
      }
    }
  }
  litFreq[256]++;
  let litLen = buildLengths(withPseudo(litFreq), 15);
  let distLen = buildLengths(withPseudo(distFreq), 15);

  const writer = new BitWriter();
  const nblocks = Math.ceil(n / OPT_BLOCK);
  const dpChains = optNewChains(n);
  let insertedUpTo = 0;
  for (let b = 0; b < nblocks; b++) {
    const start = b * OPT_BLOCK;
    const end = Math.min(n, start + OPT_BLOCK);
    const blen = end - start;
    const cacheLen = new Int16Array(blen);
    const cacheDist = new Int32Array(blen);
    const cacheLen2 = new Int16Array(blen);
    const cacheDist2 = new Int32Array(blen);
    // Optimal-parse DP over the block. Costs include extra bits.
    const lenCost = new Int32Array(259);
    for (let l = 3; l <= 258; l++) {
      const ls = lenSymbol(l);
      lenCost[l] = litLen[257 + ls] + LEN_EXT[ls];
    }
    const distCost = new Int32Array(30);
    for (let s = 0; s < 30; s++) distCost[s] = distLen[s] + DIST_EXT[s];
    const INF = 1e9;
    const cost = new Int32Array(blen + 1).fill(INF);
    const choiceLen = new Int16Array(blen + 1);
    const choiceDist = new Int32Array(blen + 1);
    cost[0] = 0;
    for (let i = 0; i < blen; i++) {
      const base = cost[i];
      if (base >= INF) continue;
      const pos = start + i;
      const lc = base + litLen[data[pos]];
      if (lc < cost[i + 1]) {
        cost[i + 1] = lc;
        choiceLen[i + 1] = 0;
      }
      while (insertedUpTo < pos) {
        optInsertPos(data, insertedUpTo, dpChains);
        insertedUpTo++;
      }
      const m = optLongestMatch(data, pos, Math.min(258, end - pos), dpChains);
      const L = m[0];
      const D = m[1];
      const L2 = m[2];
      const D2 = m[3];
      cacheLen[i] = L;
      cacheDist[i] = D;
      cacheLen2[i] = L2;
      cacheDist2[i] = D2;
      const tryMatch = (ml, md) => {
        if (ml < 3) return;
        const dc = distCost[distSymbol(md)];
        let prevBound = 0;
        for (const bound of LEN_BOUNDS) {
          if (bound > ml) break;
          const c = base + lenCost[bound] + dc;
          if (c < cost[i + bound]) {
            cost[i + bound] = c;
            choiceLen[i + bound] = bound;
            choiceDist[i + bound] = md;
          }
          prevBound = bound;
        }
        if (ml > prevBound) {
          const c = base + lenCost[ml] + dc;
          if (c < cost[i + ml]) {
            cost[i + ml] = c;
            choiceLen[i + ml] = ml;
            choiceDist[i + ml] = md;
          }
        }
      };
      tryMatch(L, D);
      if (L2 >= 3 && D2 !== D) tryMatch(L2, D2);
    }
    const blockTokens = [];
    let i = blen;
    while (i > 0) {
      const l = choiceLen[i];
      if (l === 0) {
        blockTokens.push({ lit: data[start + i - 1], dist: 0 });
        i -= 1;
      } else {
        const d = choiceDist[i];
        blockTokens.push({ lit: 257 + lenSymbol(l), dist: d, len: l });
        i -= l;
      }
    }
    blockTokens.reverse();
    const bf = new Uint32Array(286);
    const df = new Uint32Array(30);
    for (const t of blockTokens) {
      bf[t.lit]++;
      if (t.dist > 0) df[distSymbol(t.dist)]++;
    }
    bf[256]++;
    optEmitBlock(writer, blockTokens, buildLengths(bf, 15), buildLengths(df, 15), b === nblocks - 1);
    litLen = buildLengths(withPseudo(bf), 15);
    distLen = buildLengths(withPseudo(df), 15);
  }
  const raw = writer.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}

function encodeImage(rgba, width, height) {
  const cands = screen(rgba, width, height);
  let best = null;
  for (const cand of cands) {
    if (cand === null) continue;
    const chunks = chunkBytes(cand.form);
    for (const settings of FINAL_SETTINGS) {
      const z = deflateSync(cand.data, settings);
      const bytes = z.length + chunks;
      if (best === null || bytes < best.bytes) best = { form: cand.form, idat: z, bytes };
    }
  }
  // The custom optimal-parse deflate sometimes beats zlib on the screened
  // winner's data and sometimes loses: try it, verify it by inflating,
  // and keep it only when it is valid and smaller. It is worth trying
  // only when the winner's filter choice is adaptive (minsum/pairs/brute):
  // on the practice set it never beat zlib on a fixed-filter winner, and
  // skipping those keeps the run well inside the 60 s wall.
  const top = cands[0];
  if (top !== null && (top.choice === 'minsum' || top.choice === 'pairs' || top.choice === 'brute')) {
    const custom = deflateOptimal(top.data);
    if (custom !== null && custom.length + chunkBytes(top.form) < best.bytes) {
      let ok = false;
      try {
        const back = inflateSync(custom);
        ok = back.length === top.data.length && back.every((v, i) => v === top.data[i]);
      } catch {
        ok = false;
      }
      if (ok) best = { form: top.form, idat: custom, bytes: custom.length + chunkBytes(top.form) };
    }
  }
  const form = best.form;
  const chunks = [['IHDR', ihdr(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(best.idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ------------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (image.width !== W || image.height !== H) throw new Error(`${id}: ${image.width}x${image.height}, want 1280x720`);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
