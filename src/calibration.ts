import fsp from "node:fs/promises";
import path from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import { listCbz, readCbzEntries } from "./archive.ts";
import { getArchives, type ArchiveRow } from "./db.ts";
import { analyzeTile, decodeOriented, REFERENCE_ACUTANCE } from "./metrics.ts";
import type { TileMetrics } from "./types.ts";

export interface CalibrationVariant {
  label: string;
  kind: "native" | "downscale" | "upscale" | "webp" | "jpeg";
  parameter: number;
  width: number;
  effectiveWidth: number;
  effectiveRatio: number;
  detailScore: number;
  acutance: number;
  legibility: number;
  blockiness: number;
  chromaDefinition: number | null;
  bytes: number;
}

export interface ReferenceCalibration {
  extension: string;
  archiveId: number;
  filename: string;
  pageIndex: number;
  pageName: string;
  baseWidth: number;
  nativeDetail: number;
  variants: CalibrationVariant[];
  checks: { name: string; pass: boolean; detail: string }[];
}

export interface CalibrationReport {
  createdAt: string;
  referenceAcutanceSetting: number;
  references: ReferenceCalibration[];
  summary: { references: number; checksPassed: number; checksTotal: number; pass: boolean };
}

export interface CalibrateOptions {
  outDir: string;
  limit?: number;
  extension?: string;
  log?: (msg: string) => void;
}

function rank(values: number[]): number[] {
  const idx = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1].v === idx[i].v) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k].i] = r;
    i = j + 1;
  }
  return ranks;
}

export function spearman(xs: number[], ys: number[]): number {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return 0;
  const rx = rank(xs.slice(0, n));
  const ry = rank(ys.slice(0, n));
  const mx = rx.reduce((s, v) => s + v, 0) / n;
  const my = ry.reduce((s, v) => s + v, 0) / n;
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    cov += (rx[i] - mx) * (ry[i] - my);
    vx += (rx[i] - mx) ** 2;
    vy += (ry[i] - my) ** 2;
  }
  return cov / Math.sqrt(vx * vy + 1e-12);
}

async function measure(buffer: Buffer): Promise<TileMetrics> {
  const img = await decodeOriented(buffer);
  return analyzeTile(img, 0, 0, img.width, img.height);
}

function toVariant(label: string, kind: CalibrationVariant["kind"], parameter: number, buffer: Buffer, m: TileMetrics): CalibrationVariant {
  return {
    label, kind, parameter,
    width: m.width,
    effectiveWidth: m.effectiveWidth,
    effectiveRatio: m.effectiveRatio,
    detailScore: m.detailScore,
    acutance: m.acutance,
    legibility: m.legibility,
    blockiness: m.blockiness,
    chromaDefinition: m.chromaDefinition,
    bytes: buffer.length,
  };
}

async function extractReference(row: ArchiveRow): Promise<{ index: number; name: string; buffer: Buffer; rawWidth: number }> {
  const listing = await listCbz(row.path);
  if (!listing.ok) throw new Error(`cannot read ${row.filename}: ${listing.error}`);
  let index: number | null = null;
  let name: string | null = null;
  if (row.best_json) {
    try {
      const best = JSON.parse(row.best_json) as { pageIndex: number; pageName: string };
      if (listing.names[best.pageIndex] === best.pageName) {
        index = best.pageIndex;
        name = best.pageName;
      }
    } catch { /* fall through to heuristic */ }
  }
  if (index === null || name === null) {
    index = Math.min(listing.names.length - 1, Math.max(1, Math.floor(listing.names.length / 2)));
    name = listing.names[index];
  }
  let buffer: Buffer | null = null;
  const read = await readCbzEntries(row.path, (_n, b) => { buffer = b; }, new Set([name]));
  if (!read.ok || !buffer) throw new Error(`cannot read page from ${row.filename}: ${read.error ?? "empty"}`);
  return { index, name, buffer, rawWidth: row.width_median ?? 0 };
}

/**
 * Pick the most textured square from a page. The centre of a long strip can be
 * an empty background or a credit; calibrating on that would measure the void.
 */
async function chooseCropTop(raw: Awaited<ReturnType<typeof decodeOriented>>): Promise<number> {
  const side = Math.min(raw.width, raw.height);
  const maxTop = raw.height - side;
  if (maxTop <= 0) return 0;
  const tops = [...new Set([0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(maxTop * f)))];
  let bestTop = 0;
  let bestScore = -1;
  for (const top of tops) {
    const tile = await analyzeTile(raw, 0, top, side, side);
    // Prefer textured regions that also carry small-scale structure (text/line
    // work). A noisy dark panel alone is a poor reference for legibility.
    const score = tile.detailScore + 0.4 * Math.min(tile.legibility, 1.5);
    if (score > bestScore) {
      bestScore = score;
      bestTop = top;
    }
  }
  return bestTop;
}

export async function runCalibration(dbRows: ArchiveRow[], options: CalibrateOptions): Promise<CalibrationReport> {
  const log = options.log ?? (() => {});
  const limit = Math.max(1, options.limit ?? 4);
  const outDir = path.resolve(options.outDir);
  await fsp.mkdir(outDir, { recursive: true });

  const chosen: ArchiveRow[] = [];
  const seenExtensions = new Set<string>();
  for (const row of dbRows) {
    if (row.status !== "scored" || !row.best_json) continue;
    if (options.extension && row.extension !== options.extension) continue;
    if (seenExtensions.has(row.extension)) continue;
    seenExtensions.add(row.extension);
    chosen.push(row);
    if (chosen.length >= limit) break;
  }
  if (chosen.length === 0) throw new Error("no scored archives available for calibration; run scan and score first");

  const references: ReferenceCalibration[] = [];
  for (const row of chosen) {
    log(`Calibrating ${row.extension} · ${row.filename}`);
    const ref = await extractReference(row);
    const rotated = await decodeOriented(ref.buffer);
    const side = Math.min(rotated.width, rotated.height);
    const top = await chooseCropTop(rotated);
    const refBuffer = await sharp(ref.buffer, { limitInputPixels: 1_000_000_000 })
      .rotate()
      .extract({ left: 0, top, width: side, height: side })
      .png()
      .toBuffer();
    // Re-decode the cropped PNG so colourspace and orientation are identical
    // for every variant in the ladder.
    const refMeta = await sharp(refBuffer).metadata();
    const baseWidth = refMeta.width ?? side;
    const variantBuffers: { label: string; kind: CalibrationVariant["kind"]; parameter: number; buffer: Buffer }[] = [];
    variantBuffers.push({ label: "native", kind: "native", parameter: 1, buffer: refBuffer });

    // Width ladder: resampling only, lossless PNG so width is the only change.
    for (const fraction of [0.9, 0.8, 0.7, 0.6]) {
      const target = Math.round(baseWidth * fraction);
      const buffer = await sharp(refBuffer).resize(target, target, { kernel: "lanczos3", fit: "fill" }).png().toBuffer();
      variantBuffers.push({ label: `down ${(fraction * 100).toFixed(0)}% (${target}px)`, kind: "downscale", parameter: fraction, buffer });
    }

    // Upscale ladder: real enlargement followed by ordinary lossy delivery.
    for (const factor of [1.25, 1.5, 1.75, 2.0]) {
      const target = Math.round(baseWidth * factor);
      const buffer = await sharp(refBuffer)
        .resize(target, target, { kernel: "lanczos3", fit: "fill" })
        .webp({ quality: 90 })
        .toBuffer();
      variantBuffers.push({ label: `up ${factor.toFixed(2)}x (${target}px)`, kind: "upscale", parameter: factor, buffer });
    }

    // Compression ladders at fixed width.
    for (const q of [90, 70, 50, 30, 15, 5]) {
      const buffer = await sharp(refBuffer).webp({ quality: q }).toBuffer();
      variantBuffers.push({ label: `webp q${q}`, kind: "webp", parameter: q, buffer });
    }
    for (const q of [90, 70, 50, 30, 15]) {
      const buffer = await sharp(refBuffer).jpeg({ quality: q }).toBuffer();
      variantBuffers.push({ label: `jpeg q${q}`, kind: "jpeg", parameter: q, buffer });
    }

    const variants: CalibrationVariant[] = [];
    for (const v of variantBuffers) {
      const m = await measure(v.buffer);
      variants.push(toVariant(v.label, v.kind, v.parameter, v.buffer, m));
    }

    // Save one contact sheet of reference plus selected ladder points for audit.
    const previewParts = [
      variants.find((v) => v.kind === "native"),
      variants.find((v) => v.kind === "upscale" && v.parameter === 2.0),
      variants.find((v) => v.kind === "webp" && v.parameter === 5),
      variants.find((v) => v.kind === "jpeg" && v.parameter === 15),
    ];
    const tile = 320;
    // Normalise each panel to tile size for a compact contact sheet.
    const panels = await Promise.all(previewParts.map(async (part) => {
      if (!part) return null;
      const src = variantBuffers.find((v) => v.label === part.label)?.buffer;
      if (!src) return null;
      return sharp(src).resize(tile, tile, { fit: "cover" }).png().toBuffer();
    }));
    const realComposites: OverlayOptions[] = [];
    panels.forEach((p, i) => { if (p) realComposites.push({ input: p, left: i * tile, top: 0 }); });
    if (realComposites.length > 0) {
      await sharp({ create: { width: tile * realComposites.length, height: tile, channels: 3, background: "#ffffff" } })
        .composite(realComposites)
        .jpeg({ quality: 88 })
        .toFile(path.join(outDir, `${row.extension}-${row.id}-ladder.jpg`));
    }

    const native = variants[0];
    const ups = variants.filter((v) => v.kind === "upscale");
    const downs = variants.filter((v) => v.kind === "downscale");
    const webps = variants.filter((v) => v.kind === "webp");
    const jpegs = variants.filter((v) => v.kind === "jpeg");
    const checks: ReferenceCalibration["checks"] = [];

    // 1. Native image should not be falsely called upscaled.
    checks.push({
      name: "native is not flagged as upscaled",
      pass: native.effectiveRatio >= 0.85,
      detail: `effective ratio ${native.effectiveRatio.toFixed(2)} (detail ${native.detailScore.toFixed(3)})`,
    });

    // 2. Downscaled files retain native sharpness and their true pixel width.
    for (const d of downs) {
      const expectedWidth = Math.round(baseWidth * d.parameter);
      checks.push({
        name: `downscale ${(d.parameter * 100).toFixed(0)}% preserved`,
        pass: d.width === expectedWidth && d.effectiveRatio >= 0.85,
        detail: `width ${d.width}/${expectedWidth}, effective ratio ${d.effectiveRatio.toFixed(2)}`,
      });
    }

    // 3. A 2x enlargement must not be credited with 2x effective resolution.
    const up2 = ups.find((u) => u.parameter === 2.0);
    if (up2) {
      checks.push({
        name: "2x upscale detected",
        pass: up2.effectiveRatio <= 0.82,
        detail: `effective ${up2.effectiveWidth}/${up2.width} = ${(up2.effectiveRatio * 100).toFixed(0)}%`,
      });
    }
    const up15 = ups.find((u) => u.parameter === 1.5);
    if (up15) {
      checks.push({
        name: "1.5x upscale detected",
        pass: up15.effectiveRatio <= 0.9,
        detail: `effective ${up15.effectiveWidth}/${up15.width} = ${(up15.effectiveRatio * 100).toFixed(0)}%`,
      });
    }

    // 4. Lower WebP quality must not look better: legibility/detail should rank
    //    high-quality encodings above low-quality ones.
    const webpLeg = spearman(webps.map((v) => v.parameter), webps.map((v) => v.legibility));
    const webpDetail = spearman(webps.map((v) => v.parameter), webps.map((v) => v.detailScore));
    checks.push({
      name: "WebP quality ladder ranks legibility",
      pass: webpLeg >= 0.6 || webpDetail >= 0.6,
      detail: `Spearman legibility ${webpLeg.toFixed(2)}, detail ${webpDetail.toFixed(2)} (q90→q5 legibility ${webps[0].legibility.toFixed(2)}→${webps[webps.length - 1].legibility.toFixed(2)})`,
    });
    checks.push({
      name: "clean WebP is not flagged blocky",
      pass: webps[0].blockiness < 0.25,
      detail: `blockiness q90 ${webps[0].blockiness.toFixed(2)} (q5 ${webps[webps.length - 1].blockiness.toFixed(2)})`,
    });

    // 5. JPEG blocking should rise as quality falls.
    const jpegBlock = spearman(jpegs.map((v) => v.parameter), jpegs.map((v) => v.blockiness));
    checks.push({
      name: "JPEG quality ladder ranks blockiness",
      pass: jpegBlock <= -0.7,
      detail: `Spearman quality↔blockiness ${jpegBlock.toFixed(2)}; blockiness q90 ${jpegs[0].blockiness.toFixed(2)} → q15 ${jpegs[jpegs.length - 1].blockiness.toFixed(2)}`,
    });

    references.push({
      extension: row.extension,
      archiveId: row.id,
      filename: row.filename,
      pageIndex: ref.index,
      pageName: ref.name,
      baseWidth,
      nativeDetail: native.detailScore,
      variants,
      checks,
    });
    log(`  ${checks.filter((c) => c.pass).length}/${checks.length} checks passed`);
  }

  const passed = references.flatMap((r) => r.checks).filter((c) => c.pass).length;
  const total = references.flatMap((r) => r.checks).length;
  const report: CalibrationReport = {
    createdAt: new Date().toISOString(),
    referenceAcutanceSetting: REFERENCE_ACUTANCE,
    references,
    summary: { references: references.length, checksPassed: passed, checksTotal: total, pass: passed === total },
  };
  await fsp.writeFile(path.join(outDir, "calibration.json"), JSON.stringify(report, null, 2));
  await fsp.writeFile(path.join(outDir, "calibration.md"), renderCalibrationMarkdown(report));
  return report;
}

export function renderCalibrationMarkdown(report: CalibrationReport): string {
  const lines: string[] = [];
  lines.push("# Metric calibration", "");
  lines.push(`Generated: ${report.createdAt}`, "");
  lines.push(`Reference acutance setting: **${report.referenceAcutanceSetting}**`, "");
  lines.push(`Checks: **${report.summary.checksPassed}/${report.summary.checksTotal} passed** — ${report.summary.pass ? "PASS" : "NEEDS ATTENTION"}`, "");
  lines.push("The ladder is generated from real interior pages. Native art is encoded losslessly, then resampled and re-encoded at known settings. These are sanity checks for the proxies, not a claim of reference-quality image assessment.", "");
  for (const ref of report.references) {
    lines.push(`## ${ref.extension} — archive #${ref.archiveId}`, "");
    lines.push(`Source: \`${ref.filename}\` · page ${ref.pageIndex} · reference tile ${ref.baseWidth}×${ref.baseWidth}`, "");
    lines.push("| variant | width | effective | eff. ratio | detail | acutance | legibility | blockiness |", "|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const v of ref.variants) {
      lines.push(`| ${v.label} | ${v.width} | ${v.effectiveWidth} | ${v.effectiveRatio.toFixed(2)} | ${v.detailScore.toFixed(3)} | ${v.acutance.toFixed(2)} | ${v.legibility.toFixed(3)} | ${v.blockiness.toFixed(2)} |`);
    }
    lines.push("", "**Checks**", "");
    for (const c of ref.checks) lines.push(`- ${c.pass ? "PASS" : "FAIL"} — ${c.name}: ${c.detail}`);
    lines.push("", `Contact sheet: \`${ref.extension}-${ref.archiveId}-ladder.jpg\``, "");
  }
  return lines.join("\n");
}
