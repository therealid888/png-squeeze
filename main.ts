// PNG Squeeze — lossless PNG recompressor.
// Reads each /input/<id>/image.png (1280x720 RGBA, stored PNG), picks the
// smallest colour type for the image, filters every row by the minimum
// sum-of-absolute-signed heuristic, and writes a level-9 deflated PNG to
// /output/<id>/image.png. Deterministic: no clock, no randomness.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

// ---- CRC-32 (ISO 3309, the checksum PNG chunks carry) --------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---- Paeth predictor (PNG filter 4) ---------------------------------------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---- Decode an input PNG into RGBA bytes ----------------------------------
// The input is a stored colour-type-6 PNG (every row unfiltered), but the
// unfilter below handles all five filter types for robustness.
function decodePng(file) {
  const bytes = readFileSync(file);
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  const idat = [];
  while (at + 12 <= bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error('bad CRC in ' + type);
    }
    at += 12 + len;
    if (type === 'IHDR') {
      width = view.getUint32(at - len - 4);
      height = view.getUint32(at - len);
      if (data[8] !== 8 || data[9] !== 6 || data[12] !== 0) {
        throw new Error('unexpected IHDR');
      }
      colourType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }
  if (colourType !== 6 || idat.length === 0) throw new Error('not a type-6 PNG');
  const stride = width * 4;
  const raw = inflateSync(Buffer.concat(idat), { maxOutputLength: height * (stride + 1) + 1 });
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflated size');
  const rgba = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      rgba.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (i >= 4 ? rgba[o + i - 4] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) rgba[o + i] = raw[src + i] + (y > 0 ? rgba[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        rgba[o + i] = raw[src + i] + (((i >= 4 ? rgba[o + i - 4] : 0) + (y > 0 ? rgba[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= 4 ? rgba[o + i - 4] : 0;
        const b = y > 0 ? rgba[p + i] : 0;
        const c = y > 0 && i >= 4 ? rgba[p + i - 4] : 0;
        rgba[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else {
      throw new Error('bad filter type ' + ft);
    }
  }
  return { width, height, rgba };
}

// ---- Analyse one image (single pass over its pixels) -----------------------
// Returns whether every pixel is grey, whether every alpha is 255, and the
// distinct RGBA colours in first-seen order (capped at 257: past that the
// palette branch is off the table anyway).
function analyse(rgba) {
  const n = rgba.length >> 2;
  let grey = true;
  let allOpaque = true;
  const colours = new Map();
  for (let i = 0; i < n; i++) {
    const r = rgba[i * 4];
    const g = rgba[i * 4 + 1];
    const b = rgba[i * 4 + 2];
    const a = rgba[i * 4 + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) allOpaque = false;
    if (colours.size <= 256) {
      const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
      if (!colours.has(key)) colours.set(key, colours.size);
    }
  }
  return { grey, allOpaque, colours };
}

// ---- Choose the colour type for this image ---------------------------------
// grey+opaque -> 0, grey+alpha -> 4, <=256 colours -> 3 (palette),
// opaque -> 2 (RGB), otherwise -> 6 (RGBA).
function chooseType(info) {
  if (info.grey && info.allOpaque) return { type: 0, bpp: 1 };
  if (info.grey) return { type: 4, bpp: 2 };
  if (info.colours.size <= 256) return { type: 3, bpp: 1, colours: info.colours };
  if (info.allOpaque) return { type: 2, bpp: 3 };
  return { type: 6, bpp: 4 };
}

// ---- Convert RGBA into the chosen colour type's samples --------------------
function toSamples(rgba, width, height, choice) {
  const n = width * height;
  if (choice.type === 0) {
    const s = new Uint8Array(n);
    for (let i = 0; i < n; i++) s[i] = rgba[i * 4];
    return s;
  }
  if (choice.type === 4) {
    const s = new Uint8Array(n * 2);
    for (let i = 0; i < n; i++) {
      s[i * 2] = rgba[i * 4];
      s[i * 2 + 1] = rgba[i * 4 + 3];
    }
    return s;
  }
  if (choice.type === 3) {
    const s = new Uint8Array(n);
    const map = choice.colours;
    for (let i = 0; i < n; i++) {
      const key = (((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | rgba[i * 4 + 3]) >>> 0);
      s[i] = map.get(key);
    }
    return s;
  }
  if (choice.type === 2) {
    const s = new Uint8Array(n * 3);
    for (let i = 0; i < n; i++) {
      s[i * 3] = rgba[i * 4];
      s[i * 3 + 1] = rgba[i * 4 + 1];
      s[i * 3 + 2] = rgba[i * 4 + 2];
    }
    return s;
  }
  return rgba;
}

// ---- Adaptive row filtering (minimum sum of |signed| filtered bytes) -------
// filterSum scores one filter type for a row without storing its output;
// filterInto writes the winning type's filtered row.
function filterSum(type, cur, prev, bpp) {
  const n = cur.length;
  let s = 0;
  if (type === 0) {
    for (let i = 0; i < n; i++) {
      const v = cur[i];
      s += v < 128 ? v : 256 - v;
    }
  } else if (type === 1) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (i >= bpp ? cur[i - bpp] : 0)) & 0xff;
      s += v < 128 ? v : 256 - v;
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (prev === null ? 0 : prev[i])) & 0xff;
      s += v < 128 ? v : 256 - v;
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const v = (cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1)) & 0xff;
      s += v < 128 ? v : 256 - v;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const v = (cur[i] - paeth(a, b, c)) & 0xff;
      s += v < 128 ? v : 256 - v;
    }
  }
  return s;
}

function filterInto(type, cur, prev, bpp, out) {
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

// Filter every row of the sample image. `choose` is 'minsum' (each row the
// type whose filtered bytes have the least signed sum, lowest type on a tie)
// or one fixed filter type 0-4 for the whole image.
function filterImage(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type = choose;
    if (choose === 'minsum') {
      let bestSum = Infinity;
      for (let t = 0; t < 5; t++) {
        const s = filterSum(t, cur, prev, bpp);
        if (s < bestSum) {
          bestSum = s;
          type = t;
        }
      }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    filterInto(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}

// Pick the filter strategy by the size it actually deflates to. The
// minimum-sum heuristic is not always the best choice: on flat images the
// unfiltered rows repeat exactly and deflate far smaller than any filtered
// variant, while on photo-like images the adaptive or Paeth filters win.
// Trying the min-sum adaptive filter and each fixed filter, and keeping the
// smallest level-9 output, wins on both kinds. A strictly-smaller size is
// required to replace the incumbent and the candidate order is fixed, so
// the choice is deterministic. The winner is also tried with the
// Z_FILTERED strategy, which helps on some images.
function bestDeflated(samples, width, height, bpp) {
  const strategies = ['minsum', 0, 1, 2, 3, 4];
  let bestFiltered = null;
  let bestData = null;
  for (const s of strategies) {
    const filtered = filterImage(samples, width, height, bpp, s);
    const data = deflateSync(filtered, { level: 9 });
    if (bestData === null || data.length < bestData.length) {
      bestFiltered = filtered;
      bestData = data;
    }
  }
  const alt = deflateSync(bestFiltered, { level: 9, strategy: constants.Z_FILTERED });
  if (alt.length < bestData.length) bestData = alt;
  return bestData;
}

// ---- Write the answer PNG --------------------------------------------------
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function encodePng(width, height, choice, deflated) {
  const parts = [Uint8Array.from(PNG_SIG)];
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = choice.type;
  parts.push(chunk('IHDR', ihdr));
  if (choice.type === 3) {
    const entries = choice.colours.size;
    const plte = new Uint8Array(entries * 3);
    const trns = new Uint8Array(entries);
    let needTrns = false;
    for (const [key] of choice.colours) {
      const idx = choice.colours.get(key);
      plte[idx * 3] = (key >>> 24) & 0xff;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      trns[idx] = key & 0xff;
      if ((key & 0xff) !== 255) needTrns = true;
    }
    parts.push(chunk('PLTE', plte));
    if (needTrns) parts.push(chunk('tRNS', trns));
  }
  parts.push(chunk('IDAT', deflated));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ---- Main: one run answers i001..i008 --------------------------------------
const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR || '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR || '/output';
const IDS = ['i001', 'i002', 'i003', 'i004', 'i005', 'i006', 'i007', 'i008'];

for (const id of IDS) {
  const { width, height, rgba } = decodePng(join(INPUT_DIR, id, 'image.png'));
  const info = analyse(rgba);
  const choice = chooseType(info);
  const samples = toSamples(rgba, width, height, choice);
  const deflated = bestDeflated(samples, width, height, choice.bpp);
  const png = encodePng(width, height, choice, deflated);
  const dir = join(OUTPUT_DIR, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'image.png'), png);
}
