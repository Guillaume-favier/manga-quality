import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32 } from "node:zlib";
import sharp from "sharp";
import type { ImageQuality, VersionQuality } from "../src/types.ts";

/** Deterministic, text-rich synthetic artwork (not a real manga page). */
export function makeArtRaw(width: number, height: number, seed = 1): Buffer {
  const buf = Buffer.alloc(width * height * 3);
  const put = (x: number, y: number, r: number, g: number, b: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const p = (y * width + x) * 3;
    buf[p] = Math.max(0, Math.min(255, Math.round(r)));
    buf[p + 1] = Math.max(0, Math.min(255, Math.round(g)));
    buf[p + 2] = Math.max(0, Math.min(255, Math.round(b)));
  };
  // Soft colourful backdrop with a gradient and diagonal banding.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const gx = x / Math.max(1, width - 1);
      const gy = y / Math.max(1, height - 1);
      let r = 35 + 90 * gx + 25 * Math.sin((x + y + seed * 17) / 23);
      let g = 45 + 80 * gy + 20 * Math.cos((x * 0.7 - y + seed * 11) / 19);
      let b = 80 + 100 * (1 - gx) * (1 - gy);
      const cell = (Math.floor(x / 47) * 5 + Math.floor(y / 53) * 3 + seed) % 4;
      if (cell === 0) { r = 244; g = 240; b = 226; }
      else if (cell === 1) { r = 24; g = 29; b = 44; }
      else if (cell === 2) { r = 120 + 80 * gx; g = 180 * (1 - gy) + 30; b = 210; }
      put(x, y, r, g, b);
    }
  }
  // Hard-edged panel frames and figure-like shapes.
  const frame = (x0: number, y0: number, x1: number, y1: number, t = 3) => {
    for (let tY = 0; tY < t; tY++) for (let x = x0; x <= x1; x++) {
      put(x, y0 + tY, 8, 8, 10); put(x, y1 - tY, 8, 8, 10);
    }
    for (let tX = 0; tX < t; tX++) for (let y = y0; y <= y1; y++) {
      put(x0 + tX, y, 8, 8, 10); put(x1 - tX, y, 8, 8, 10);
    }
  };
  const panels = Math.max(2, Math.floor(height / 220));
  for (let p = 0; p < panels; p++) {
    const y0 = Math.floor((p * height) / panels) + 10;
    const y1 = Math.min(height - 4, Math.floor(((p + 0.85) * height) / panels));
    frame(12 + (p % 2) * 8, y0, width - 14 - (p % 3) * 5, y1, 3 + (p % 2));
  }
  // Thin diagonal/vertical speed lines across some panels.
  for (let i = 0; i < Math.floor(width / 7); i++) {
    const x0 = (i * 37 + seed * 13) % width;
    const yStart = ((i * 53 + seed * 29) % Math.max(1, height - 120));
    const len = 60 + (i % 5) * 42;
    for (let d = 0; d < len; d++) {
      const y = yStart + d;
      const x = (x0 + Math.floor(d * 0.18)) % width;
      if (i % 3 === 0) { put(x, y, 250, 250, 250); put((x + 1) % width, y, 15, 15, 20); }
      else if (i % 3 === 1) { put(x, y, 255, 210, 40); }
      else { put(x, y, 180, 40, 60); put(x, (y + 1) % height, 20, 20, 25); }
    }
  }
  // Text-like 2–3 px strokes inside white blocks.
  for (let line = 0; line < Math.floor(height / 26); line++) {
    const by = 18 + line * 26;
    const bx = 30 + ((line * 71 + seed * 7) % Math.max(1, width - 180));
    const bw = 70 + ((line * 37) % 90);
    for (let y = by; y < Math.min(height, by + 15); y++) for (let x = bx; x < Math.min(width, bx + bw); x++) put(x, y, 250, 250, 250);
    for (let ch = 0; ch < Math.floor(bw / 9); ch++) {
      const cx = bx + 4 + ch * 9;
      for (let sy = 0; sy < 9; sy++) for (let sx = 0; sx < 4; sx++) {
        const on = ((ch * 7 + sy * 5 + sx * 3 + line + seed) % 5) < 2 || sy === 0 || sx === 0;
        if (on) for (let th = 0; th < 2; th++) put(cx + sx, by + 3 + sy, 5, 5, 8);
      }
    }
  }
  return buf;
}

export async function makeArt(
  width: number,
  height: number,
  options: { format?: "png" | "webp" | "jpeg"; quality?: number; seed?: number } = {},
): Promise<Buffer> {
  const raw = makeArtRaw(width, height, options.seed ?? 1);
  let img = sharp(raw, { raw: { width, height, channels: 3 } });
  if (options.format === "jpeg") img = img.jpeg({ quality: options.quality ?? 90 });
  else if (options.format === "webp") img = img.webp({ quality: options.quality ?? 90 });
  else img = img.png();
  return img.toBuffer();
}

export function makeSolid(width: number, height: number, rgb: [number, number, number] = [250, 250, 250]): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < width * height; i++) {
    raw[i * 3] = rgb[0]; raw[i * 3 + 1] = rgb[1]; raw[i * 3 + 2] = rgb[2];
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
}

/** Minimal STORE-only ZIP writer for CBZ fixtures. */
export function makeZip(entries: { name: string; data: Buffer | string }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const data = typeof entry.data === "string" ? Buffer.from(entry.data, "utf8") : entry.data;
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralDir, end]);
}

export async function makeTempDir(prefix = "manga-quality-test-"): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function writeCbz(filePath: string, pages: { name: string; data: Buffer | string }[]): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  await fsp.writeFile(filePath, makeZip(pages));
}

/** A synthetic chapter: optional first credit page + interior art pages. */
export async function makeChapterPages(options: {
  count?: number;
  width?: number;
  height?: number;
  format?: "png" | "webp" | "jpeg";
  quality?: number;
  includeFirstCredit?: boolean;
  lastBlank?: boolean;
  seed?: number;
} = {}): Promise<{ name: string; data: Buffer }[]> {
  const count = options.count ?? 12;
  const width = options.width ?? 800;
  const height = options.height ?? 1100;
  const pages: { name: string; data: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    let data: Buffer;
    if (i === 0 && options.includeFirstCredit) data = await makeSolid(width, height, [20, 20, 25]);
    else if (i === count - 1 && options.lastBlank) data = await makeSolid(width, height, [248, 248, 248]);
    else data = await makeArt(width, height, { format: options.format ?? "png", quality: options.quality, seed: (options.seed ?? 1) + i });
    pages.push({ name: `${i}-${(i * 2654435761 >>> 0).toString(16).padStart(8, "0")}`, data });
  }
  return pages;
}

/** Build a minimal VersionQuality for rule/unit tests. */
export function fakeQuality(overrides: Partial<VersionQuality> = {}): VersionQuality {
  const base: VersionQuality = {
    status: "scored", category: "clean_standard", issues: [], sampledCount: 3, contentCount: 3,
    widthMedian: 800, widthFloor: 800, widthMax: 800, effectiveWidthMedian: 800, effectiveWidthFloor: 800,
    upscaleRatio: 1, detailScoreMedian: 0.45, acutanceMedian: 0.72, legibilityMedian: 0.2, legibilityFloor: 0.15,
    blockinessMedian: 0.05, blockinessWorst: 0.08, hfNoiseMedian: 0.03, chromaDefinitionMedian: null,
    bandingWorst: 0.2, colorRatio: 1, codecs: ["webp-lossy"], best: null, error: null, sampledPages: [1, 2, 3], skipped: [],
  };
  return { ...base, ...overrides };
}

export function fakeImage(overrides: Partial<ImageQuality> = {}): ImageQuality {
  return {
    pageIndex: 1, pageName: "1-a", tileCount: 1, width: 800, height: 1100, effectiveWidth: 800, effectiveRatio: 1,
    upscaleRatio: 1, detailScore: 0.45, acutance: 0.72, legibility: 0.2, blockiness: 0.05, blockiness8: 0.05,
    blockiness16: 0.04, hfNoise: 0.03, chromaDefinition: null, colorAmount: 1, isColor: false, banding: 0.2,
    clippedFraction: 0.05, lumaStd: 60, ...overrides,
  };
}
