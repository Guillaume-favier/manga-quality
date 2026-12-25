import { listCbz, readCbzEntries } from "./archive.ts";
import { analyzePageBuffer, median, percentile } from "./metrics.ts";
import { classifyVersion, compareImages } from "./quality-rules.ts";
import type { ImageQuality, SkippedPage, VersionQuality } from "./types.ts";

export interface ScoreTask {
  archiveId: number;
  zipPath: string;
  codecs: string[];
  imageErrors: number;
  zipOkFromScan: boolean;
  maxSamples?: number;
}

function evenIndices(start: number, endExclusive: number, count: number): number[] {
  const n = Math.max(0, endExclusive - start);
  if (n === 0 || count === 0) return [];
  const k = Math.min(n, count);
  if (k === 1) return [Math.floor((start + endExclusive - 1) / 2)];
  const out = new Set<number>();
  for (let i = 0; i < k; i++) {
    const pos = Math.round((i * (n - 1)) / (k - 1));
    out.add(start + pos);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Analyse several interior images and return a compact, chapter-level result.
 * The first image is always excluded (scan-group credit). With enough pages the
 * last image is also excluded as a probable end-credit/ad page; blank and banner
 * images are detected and skipped. No per-image pixels are retained.
 */
export function makeFailedQuality(
  task: Pick<ScoreTask, "codecs">,
  category: "error" | "no_content",
  error: string,
  extra: Partial<VersionQuality> = {},
): VersionQuality {
  const base: Omit<VersionQuality, "category" | "issues"> = {
    status: category,
    sampledCount: 0,
    contentCount: 0,
    widthMedian: null,
    widthFloor: null,
    widthMax: null,
    effectiveWidthMedian: null,
    effectiveWidthFloor: null,
    upscaleRatio: null,
    detailScoreMedian: null,
    acutanceMedian: null,
    legibilityMedian: null,
    legibilityFloor: null,
    blockinessMedian: null,
    blockinessWorst: null,
    hfNoiseMedian: null,
    chromaDefinitionMedian: null,
    bandingWorst: null,
    colorRatio: null,
    codecs: [...new Set(task.codecs)].sort(),
    best: null,
    error,
    sampledPages: [],
    skipped: [],
    ...extra,
  };
  return { ...base, ...classifyVersion(base) };
}

export async function scoreArchive(task: ScoreTask, log: (msg: string) => void = () => {}): Promise<VersionQuality> {
  const maxSamples = Math.max(1, task.maxSamples ?? 9);
  const failed = (category: "error" | "no_content", error: string, extra: Partial<VersionQuality> = {}): VersionQuality =>
    makeFailedQuality(task, category, error, extra);

  const listing = await listCbz(task.zipPath);
  if (!listing.ok) return failed("error", listing.error ?? "invalid CBZ");
  if (listing.names.length === 0) return failed("no_content", "archive contains no image pages");

  // First image is the scan-group credit. Last is often a credits/ad page when
  // the chapter is long enough that dropping it costs no meaningful coverage.
  const lastExclusive = listing.names.length >= 8 ? listing.names.length - 1 : listing.names.length;
  const eligibleStart = 1;
  if (lastExclusive <= eligibleStart) {
    return failed("no_content", "no interior pages after excluding the first image");
  }

  const poolCount = Math.min(lastExclusive - eligibleStart, Math.max(maxSamples * 3, 12));
  const selectedIndices = evenIndices(eligibleStart, lastExclusive, poolCount);
  const indexByName = new Map<string, number>();
  for (const idx of selectedIndices) indexByName.set(listing.names[idx], idx);
  const selectedNames = new Set(indexByName.keys());

  const qualities: ImageQuality[] = [];
  const skipped: SkippedPage[] = [];
  const sampledPages: number[] = [];
  let sampledCount = 0;
  let contentCount = 0;

  const read = await readCbzEntries(task.zipPath, async (name, buffer) => {
    const pageIndex = indexByName.get(name);
    if (pageIndex === undefined || contentCount >= maxSamples) return;
    sampledPages.push(pageIndex);
    sampledCount++;
    const result = await analyzePageBuffer(buffer, pageIndex, name);
    if (result.skipped) {
      skipped.push(result.skipped);
    } else if (result.quality) {
      qualities.push({ ...result.quality, pageIndex, pageName: name });
      contentCount++;
    }
  }, selectedNames);

  if (!read.ok) {
    return failed("error", read.error ?? "zip read error", { sampledPages, skipped });
  }
  for (const [name, error] of read.errors) {
    const pageIndex = indexByName.get(name);
    if (pageIndex !== undefined) {
      skipped.push({ pageIndex, pageName: name, reason: "decode_error", detail: error });
    }
  }

  if (qualities.length === 0) {
    const extra = { sampledCount, sampledPages, skipped };
    const result = failed(
      skipped.some((s) => s.reason === "decode_error") ? "error" : "no_content",
      "no analysable content images in sample",
      extra,
    );
    return result;
  }

  qualities.sort((a, b) => a.pageIndex - b.pageIndex);
  let best = qualities[0];
  for (const q of qualities.slice(1)) if (compareImages(q, best) < 0) best = q;

  const widths = qualities.map((q) => q.width);
  const effs = qualities.map((q) => q.effectiveWidth);
  const block = qualities.map((q) => q.blockiness);
  const legibility = qualities.map((q) => q.legibility);
  const chroma = qualities.filter((q) => q.chromaDefinition !== null).map((q) => q.chromaDefinition as number);
  const widthMedian = median(widths);
  const effectiveWidthMedian = median(effs);

  const base: Omit<VersionQuality, "category" | "issues"> = {
    status: "scored",
    sampledCount,
    contentCount: qualities.length,
    widthMedian,
    widthFloor: Math.min(...widths),
    widthMax: Math.max(...widths),
    effectiveWidthMedian,
    effectiveWidthFloor: Math.min(...effs),
    upscaleRatio: widthMedian / effectiveWidthMedian,
    detailScoreMedian: median(qualities.map((q) => q.detailScore)),
    acutanceMedian: median(qualities.map((q) => q.acutance)),
    legibilityMedian: median(legibility),
    legibilityFloor: percentile(legibility, 0.25),
    blockinessMedian: median(block),
    blockinessWorst: percentile(block, 0.75),
    hfNoiseMedian: median(qualities.map((q) => q.hfNoise)),
    chromaDefinitionMedian: chroma.length ? median(chroma) : null,
    bandingWorst: Math.max(...qualities.map((q) => q.banding)),
    colorRatio: qualities.filter((q) => q.isColor).length / qualities.length,
    codecs: [...new Set(task.codecs)].sort(),
    best,
    error: null,
    sampledPages,
    skipped,
  };

  const result: VersionQuality = { ...base, ...classifyVersion(base) };
  // A readable sample does not excuse a corrupt page elsewhere in the archive.
  if (task.imageErrors > 0 || !task.zipOkFromScan) {
    if (!result.issues.includes("integrity_error")) result.issues.push("integrity_error");
    result.category = "broken";
  }
  log(`  ${qualities.length} content image(s), width ${widthMedian}, effective ${effectiveWidthMedian}, ${result.category}`);
  return result;
}
