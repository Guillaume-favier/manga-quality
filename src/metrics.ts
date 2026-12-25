import sharp from "sharp";
import type { ImageQuality, SkippedPage, TileMetrics } from "./types.ts";

/**
 * Typical edge acutance of clean, native-resolution artwork. Effective width
 * scales pixel width by acutance relative to this value, so a soft or upscaled
 * 1600 px file does not receive credit for 1600 px of real edge detail.
 * Calibrated with `manga-quality calibrate`; see README for limitations.
 */
export const REFERENCE_ACUTANCE = 0.72;
export const MAX_TILES_PER_IMAGE = 5;

type RawImage = { data: Buffer; width: number; height: number; channels: 1 | 3 | 4 };

function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

export function median(values: number[]): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const idx = clamp((s.length - 1) * p, 0, s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return s[lo];
  return s[lo] + (s[hi] - s[lo]) * (idx - lo);
}

export async function decodeOriented(buffer: Buffer): Promise<RawImage> {
  const { data, info } = await sharp(buffer, {
    limitInputPixels: 1_000_000_000,
    animated: false,
  })
    .rotate()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 && info.channels !== 3 && info.channels !== 4) {
    throw new Error(`unsupported channel count ${info.channels}`);
  }
  return { data, width: info.width, height: info.height, channels: info.channels };
}

interface Planes {
  y: Float32Array;
  cb: Float32Array | null;
  cr: Float32Array | null;
  width: number;
  height: number;
  colorAmount: number;
  clippedFraction: number;
}

function extractPlanes(img: RawImage, left: number, top: number, w: number, h: number): Planes {
  const n = w * h;
  const y = new Float32Array(n);
  const cb = new Float32Array(n);
  const cr = new Float32Array(n);
  const ch = img.channels;
  let clipped = 0;
  let colorSum = 0;
  let colorCount = 0;

  for (let row = 0; row < h; row++) {
    const srcRow = ((top + row) * img.width + left) * ch;
    const dstRow = row * w;
    if (ch === 1) {
      for (let x = 0; x < w; x++) {
        const v = img.data[srcRow + x];
        y[dstRow + x] = v;
        if (v <= 2 || v >= 253) clipped++;
      }
    } else {
      for (let x = 0; x < w; x++) {
        const p = srcRow + x * ch;
        const r = img.data[p];
        const g = img.data[p + 1];
        const b = img.data[p + 2];
        const yy = 0.299 * r + 0.587 * g + 0.114 * b;
        y[dstRow + x] = yy;
        if (yy <= 2 || yy >= 253) clipped++;
        // Only sample chroma sparsely; it is a content descriptor, not a
        // per-pixel quality measurement.
        if (((row * w + x) & 3) === 0) {
          const cbi = -0.168736 * r - 0.331264 * g + 0.5 * b;
          const cri = 0.5 * r - 0.418688 * g - 0.081312 * b;
          colorSum += Math.abs(cbi) + Math.abs(cri);
          colorCount += 2;
        }
      }
    }
  }

  if (ch === 1) {
    // A true single-channel image is grayscale.
    return { y, cb: null, cr: null, width: w, height: h, colorAmount: 0, clippedFraction: clipped / n };
  }

  // Populate chroma at quarter resolution by sampling 2x2 blocks. It is enough
  // to detect colour, clipping and chroma definition without extra full planes.
  const cw = Math.floor(w / 2);
  const chh = Math.floor(h / 2);
  let chromaPixels = 0;
  for (let yy = 0; yy < chh; yy++) {
    for (let xx = 0; xx < cw; xx++) {
      const p = ((top + yy * 2) * img.width + left + xx * 2) * ch;
      const r = img.data[p];
      const g = img.data[p + 1];
      const b = img.data[p + 2];
      cb[yy * cw + xx] = -0.168736 * r - 0.331264 * g + 0.5 * b;
      cr[yy * cw + xx] = 0.5 * r - 0.418688 * g - 0.081312 * b;
      chromaPixels++;
    }
  }
  return {
    y, cb: cw > 1 && chh > 1 ? cb : null, cr: cw > 1 && chh > 1 ? cr : null,
    width: w, height: h, colorAmount: colorCount ? colorSum / colorCount : 0,
    clippedFraction: clipped / n,
  };
}

function meanAbsGradientAndLaplacian(a: Float32Array, w: number, h: number): {
  meanGrad: number;
  meanAbsLap: number;
  p90AbsLap: number;
  gradAt: Float32Array;
} {
  const gradAt = new Float32Array(w * h);
  let gradSum = 0;
  let lapSum = 0;
  const absLaps: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const dx = (a[i + 1] - a[i - 1]) * 0.5;
      const dy = (a[i + w] - a[i - w]) * 0.5;
      const g = Math.abs(dx) + Math.abs(dy);
      gradAt[i] = g;
      gradSum += g;
      const lap = Math.abs(4 * a[i] - a[i - 1] - a[i + 1] - a[i - w] - a[i + w]);
      lapSum += lap;
      absLaps.push(lap);
    }
  }
  const interior = Math.max(1, (w - 2) * (h - 2));
  // Subsample the percentile for very large tiles to bound memory.
  const step = Math.max(1, Math.floor(absLaps.length / 80_000));
  const sampled = step === 1 ? absLaps : absLaps.filter((_, i) => i % step === 0);
  return {
    meanGrad: gradSum / interior,
    meanAbsLap: lapSum / interior,
    p90AbsLap: percentile(sampled, 0.9),
    gradAt,
  };
}

/**
 * Blockiness: periodic discontinuity on the 8x8 or 16x16 transform grid relative
 * to non-grid neighbours. Absolute offsets keep the measurement aligned when a
 * tile is cut from the middle of a long strip.
 *
 * The vertical and horizontal grid scores are combined with min(), not max():
 * transform blocking appears on both axes, whereas panel borders, speed lines
 * or architecture in the artwork can align with a grid on one axis and produce
 * large false positives. A real grid must be present in both directions.
 */
function blockiness(y: Float32Array, w: number, h: number, leftOffset: number, topOffset: number, period: number): number {
  let vBoundary = 0, vBoundaryCount = 0, vOther = 0, vOtherCount = 0;
  let hBoundary = 0, hBoundaryCount = 0, hOther = 0, hOtherCount = 0;

  for (let x = 1; x < w; x++) {
    const isBoundary = (leftOffset + x) % period === 0;
    let colSum = 0;
    const n = h - 2;
    for (let row = 1; row < h - 1; row++) {
      colSum += Math.abs(y[row * w + x] - y[row * w + x - 1]);
    }
    if (isBoundary) {
      vBoundary += colSum / n;
      vBoundaryCount++;
    } else {
      vOther += colSum / n;
      vOtherCount++;
    }
  }
  for (let row = 1; row < h - 1; row++) {
    const isBoundary = (topOffset + row) % period === 0;
    let rowSum = 0;
    const n = w - 2;
    for (let x = 1; x < w - 1; x++) {
      rowSum += Math.abs(y[row * w + x] - y[(row - 1) * w + x]);
    }
    if (isBoundary) {
      hBoundary += rowSum / n;
      hBoundaryCount++;
    } else {
      hOther += rowSum / n;
      hOtherCount++;
    }
  }
  if (vBoundaryCount === 0 || vOtherCount === 0 || hBoundaryCount === 0 || hOtherCount === 0) return 0;
  const vo = vOther / vOtherCount;
  const ho = hOther / hOtherCount;
  const vertical = vo < 0.05 ? 0 : clamp((vBoundary / vBoundaryCount) / vo - 1, 0, 5);
  const horizontal = ho < 0.05 ? 0 : clamp((hBoundary / hBoundaryCount) / ho - 1, 0, 5);
  return Math.min(vertical, horizontal);
}

/**
 * Chroma acutance from 2x2-sampled chroma. Higher means colour boundaries retain
 * more definition; lower is consistent with bleed from subsampling/compression.
 */
function chromaAcutance(cb: Float32Array, cr: Float32Array, w: number, h: number): number {
  const cw = Math.floor(w / 2);
  const ch = Math.floor(h / 2);
  let grad = 0;
  let lap = 0;
  let count = 0;
  for (let y = 1; y < ch - 1; y++) {
    for (let x = 1; x < cw - 1; x++) {
      const i = y * cw + x;
      for (const p of [cb, cr]) {
        const dx = (p[i + 1] - p[i - 1]) * 0.5;
        const dy = (p[i + cw] - p[i - cw]) * 0.5;
        grad += Math.abs(dx) + Math.abs(dy);
        lap += Math.abs(4 * p[i] - p[i - 1] - p[i + 1] - p[i - cw] - p[i + cw]);
        count++;
      }
    }
  }
  if (count === 0) return 0;
  const g = grad / count;
  const l = lap / count;
  // Ratio of curvature to gradient is scale-free and rises with sharpness.
  return clamp(l / (2 * g + 0.2), 0, 10);
}

/**
 * Banding heuristic: in smooth gradients, a banded image has many exactly
 * constant neighbours interrupted by discrete jumps. Dithered or clean
 * gradients mostly step by one level and score low.
 */
function bandingIndex(y: Float32Array, w: number, h: number, gradAt: Float32Array): number {
  let zero = 0;
  let jump = 0;
  let total = 0;
  for (let row = 1; row < h - 1; row++) {
    for (let x = 1; x < w - 1; x++) {
      const i = row * w + x;
      if (gradAt[i] > 3.5) continue;
      const a = y[i];
      if (a < 6 || a > 249) continue;
      for (const j of [i + 1, i + w]) {
        const d = Math.abs(a - y[j]);
        total++;
        if (d === 0) zero++;
        else if (d >= 2) jump++;
      }
    }
  }
  if (total < 200) return 0;
  return clamp((zero / total) * (jump / total) * 4, 0, 1);
}

function hashGradientNoise(gradAt: Float32Array, y: Float32Array, w: number, h: number): number {
  // High-frequency energy in flat areas. Text and screentone are naturally
  // high-frequency, so this is a diagnostic rather than a standalone verdict.
  let sum = 0;
  let count = 0;
  for (let row = 2; row < h - 2; row += 2) {
    for (let x = 2; x < w - 2; x += 2) {
      const i = row * w + x;
      if (gradAt[i] > 8) continue;
      const lap = Math.abs(4 * y[i] - y[i - 1] - y[i + 1] - y[i - w] - y[i + w]);
      sum += lap;
      count++;
    }
  }
  return count ? clamp(sum / count / 64, 0, 5) : 0;
}

function boxBlur(src: Float32Array, w: number, h: number, radius: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const out = new Float32Array(w * h);
  const k = 2 * radius + 1;
  for (let y = 0; y < h; y++) {
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += src[y * w + clamp(x, 0, w - 1)];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = sum / k;
      sum += src[y * w + clamp(x + radius + 1, 0, w - 1)] - src[y * w + clamp(x - radius, 0, w - 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += tmp[clamp(y, 0, h - 1) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = sum / k;
      sum += tmp[clamp(y + radius + 1, 0, h - 1) * w + x] - tmp[clamp(y - radius, 0, h - 1) * w + x];
    }
  }
  return out;
}

function totalVariation(a: Float32Array, w: number, h: number): number {
  let sum = 0;
  for (let y = 0; y < h; y++) {
    const base = y * w;
    for (let x = 0; x < w - 1; x++) sum += Math.abs(a[base + x + 1] - a[base + x]);
  }
  for (let y = 0; y < h - 1; y++) {
    const base = y * w;
    for (let x = 0; x < w; x++) sum += Math.abs(a[base + w + x] - a[base + x]);
  }
  return sum;
}

/**
 * Detail response: how much of the image's pixel-scale variation survives a
 * 5x5 low-pass. Sharp, native-resolution art retains a high fraction; blurred
 * or upscaled art loses little because it is already smooth at that scale.
 */
export function detailResponse(gray: Float32Array, w: number, h: number): number {
  const total = totalVariation(gray, w, h);
  if (total < 1e-6) return 0;
  const blurred = boxBlur(gray, w, h, 2);
  const after = totalVariation(blurred, w, h);
  return clamp(1 - after / total, 0, 1);
}

/** Width scaled by edge acutance relative to calibrated native artwork. */
export function effectiveWidthFromAcutance(width: number, acutance: number): number {
  return Math.round(clamp(width * (acutance / REFERENCE_ACUTANCE), width * 0.2, width));
}

export async function analyzeTile(
  img: RawImage,
  left: number,
  top: number,
  w: number,
  h: number,
): Promise<TileMetrics> {
  const p = extractPlanes(img, left, top, w, h);
  const { meanGrad, meanAbsLap, p90AbsLap, gradAt } = meanAbsGradientAndLaplacian(p.y, w, h);
  const acutance = clamp(meanAbsLap / (2 * meanGrad + 0.05), 0, 20);
  const legibility = clamp(p90AbsLap / 128, 0, 2);
  const b8 = blockiness(p.y, w, h, left, top, 8);
  const b16 = blockiness(p.y, w, h, left, top, 16);
  const block = Math.max(b8, b16 * 0.9);
  const detail = detailResponse(p.y, w, h);
  const effectiveWidth = effectiveWidthFromAcutance(w, acutance);

  let chromaDef: number | null = null;
  let isColor = false;
  if (p.cb && p.cr) {
    isColor = p.colorAmount > 2.2;
    if (isColor) chromaDef = chromaAcutance(p.cb, p.cr, w, h);
  }

  return {
    width: w,
    height: h,
    effectiveWidth,
    effectiveRatio: effectiveWidth / w,
    detailScore: detail,
    acutance,
    legibility,
    blockiness: block,
    blockiness8: b8,
    blockiness16: b16,
    hfNoise: hashGradientNoise(gradAt, p.y, w, h),
    chromaDefinition: chromaDef,
    colorAmount: p.colorAmount,
    isColor,
    banding: bandingIndex(p.y, w, h, gradAt),
    clippedFraction: p.clippedFraction,
    lumaStd: Math.sqrt(p.y.reduce((s, v) => s + v * v, 0) / p.y.length - (p.y.reduce((s, v) => s + v, 0) / p.y.length) ** 2),
  };
}

function tileCoordinates(w: number, h: number): { left: number; top: number; width: number; height: number }[] {
  if (h <= w * 2.2) return [{ left: 0, top: 0, width: w, height: h }];
  const count = h >= w * 4.5 ? 5 : 3;
  const tileH = Math.min(h, w);
  const centers = count === 5 ? [0.1, 0.3, 0.5, 0.7, 0.9] : [0.2, 0.5, 0.8];
  const tops = new Set<number>();
  for (const c of centers) {
    const top = clamp(Math.round(c * h - tileH / 2), 0, h - tileH);
    tops.add(top);
  }
  return [...tops].sort((a, b) => a - b).map((top) => ({ left: 0, top, width: w, height: tileH }));
}

function quickLumaStats(img: RawImage): { std: number; range: number } {
  const ch = img.channels;
  const stride = Math.max(1, Math.floor(Math.sqrt((img.width * img.height) / 20_000)));
  let n = 0;
  let sum = 0;
  let sum2 = 0;
  let min = 255;
  let max = 0;
  for (let y = 0; y < img.height; y += stride) {
    for (let x = 0; x < img.width; x += stride) {
      const p = (y * img.width + x) * ch;
      const v = ch === 1 ? img.data[p] : 0.299 * img.data[p] + 0.587 * img.data[p + 1] + 0.114 * img.data[p + 2];
      sum += v;
      sum2 += v * v;
      if (v < min) min = v;
      if (v > max) max = v;
      n++;
    }
  }
  const mean = sum / Math.max(1, n);
  const std = Math.sqrt(Math.max(0, sum2 / Math.max(1, n) - mean * mean));
  return { std, range: max - min };
}

export type PageAnalysis =
  | { skipped: SkippedPage; quality: null }
  | { skipped: null; quality: ImageQuality };

export async function analyzePageBuffer(buffer: Buffer, pageIndex: number, pageName: string): Promise<PageAnalysis> {
  let img: RawImage;
  try {
    img = await decodeOriented(buffer);
  } catch (err) {
    return {
      skipped: {
        pageIndex, pageName, reason: "decode_error",
        detail: err instanceof Error ? err.message : String(err),
      },
      quality: null,
    };
  }

  if (img.width < 200) {
    return { skipped: { pageIndex, pageName, reason: "too_small", detail: `width ${img.width}` }, quality: null };
  }
  if (img.height < img.width * 0.35) {
    return { skipped: { pageIndex, pageName, reason: "banner", detail: `${img.width}x${img.height}` }, quality: null };
  }
  const stats = quickLumaStats(img);
  if (stats.std < 5.5 && stats.range < 32) {
    return { skipped: { pageIndex, pageName, reason: "blank", detail: `luma std ${stats.std.toFixed(1)}` }, quality: null };
  }

  const coords = tileCoordinates(img.width, img.height);
  const tiles: TileMetrics[] = [];
  for (const c of coords) {
    tiles.push(await analyzeTile(img, c.left, c.top, c.width, c.height));
  }
  const eff = median(tiles.map((t) => t.effectiveWidth));
  const colorTiles = tiles.filter((t) => t.isColor && t.chromaDefinition !== null);
  const quality: ImageQuality = {
    pageIndex,
    pageName,
    tileCount: tiles.length,
    width: img.width,
    height: img.height,
    effectiveWidth: eff,
    effectiveRatio: eff / img.width,
    upscaleRatio: img.width / eff,
    detailScore: median(tiles.map((t) => t.detailScore)),
    acutance: median(tiles.map((t) => t.acutance)),
    legibility: median(tiles.map((t) => t.legibility)),
    blockiness: median(tiles.map((t) => t.blockiness)),
    blockiness8: median(tiles.map((t) => t.blockiness8)),
    blockiness16: median(tiles.map((t) => t.blockiness16)),
    hfNoise: median(tiles.map((t) => t.hfNoise)),
    chromaDefinition: colorTiles.length ? median(colorTiles.map((t) => t.chromaDefinition as number)) : null,
    colorAmount: median(tiles.map((t) => t.colorAmount)),
    isColor: colorTiles.length > 0,
    banding: median(tiles.map((t) => t.banding)),
    clippedFraction: median(tiles.map((t) => t.clippedFraction)),
    lumaStd: median(tiles.map((t) => t.lumaStd)),
  };
  return { skipped: null, quality };
}
