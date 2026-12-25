import type { ImageQuality, VersionQuality } from "./types.ts";

export const METRIC_VERSION = "2026-12-width-v5";

/**
 * Thresholds are deliberately explicit and versioned. They are calibrated by
 * `manga-quality calibrate` and should be revisited when metrics change.
 */
export const RULES = {
  lowResolutionEffectiveWidth: 620,
  softUpscaleRatio: 1.18,
  upscaleRatio: 1.35,
  /** Two-axis grid blocking matching roughly JPEG quality <= 35, or inherited from one. */
  blockinessChapterWorst: 0.32,
  blockinessChapterMedian: 0.28,
  blockinessImage: 0.3,
  cleanHighResEffectiveWidth: 1000,
  cleanStandardEffectiveWidth: 800,
} as const;

export const CATEGORY_RANK: Record<string, number> = {
  clean_highres: 7,
  clean_standard: 6,
  clean_downscaled: 5,
  soft: 4,
  upscaled: 3,
  blocky: 2,
  low_resolution: 1,
  broken: 0,
};

export function imageIssues(image: ImageQuality): string[] {
  const issues: string[] = [];
  if (image.effectiveWidth < RULES.lowResolutionEffectiveWidth) issues.push("low_resolution");
  if (image.blockiness >= RULES.blockinessImage) issues.push("blocky");
  if (image.upscaleRatio >= RULES.upscaleRatio) issues.push("upscaled");
  return issues;
}

export function classifyVersion(input: Omit<VersionQuality, "category" | "issues">): { category: string; issues: string[] } {
  const issues: string[] = [];
  if (input.status === "error") return { category: "broken", issues: ["zip_invalid"] };
  if (input.status === "no_content") return { category: "broken", issues: ["no_content"] };
  if (input.widthMedian === null || input.effectiveWidthMedian === null) {
    return { category: "broken", issues: ["no_content"] };
  }

  const eff = input.effectiveWidthMedian;
  const blockWorst = input.blockinessWorst ?? 0;
  const blockMedian = input.blockinessMedian ?? 0;
  const upscale = input.upscaleRatio ?? 1;

  if (input.skipped.some((s) => s.reason === "decode_error")) issues.push("decode_error");
  if (eff < RULES.lowResolutionEffectiveWidth) issues.push("low_resolution");
  if (blockWorst >= RULES.blockinessChapterWorst && blockMedian >= RULES.blockinessChapterMedian) {
    issues.push("blocky");
  }
  if (upscale >= RULES.upscaleRatio) issues.push("upscaled");
  if (upscale >= RULES.softUpscaleRatio && !issues.includes("upscaled")) issues.push("soft");

  let category: string;
  if (issues.includes("decode_error")) category = "broken";
  else if (issues.includes("low_resolution")) category = "low_resolution";
  else if (issues.includes("blocky")) category = "blocky";
  else if (issues.includes("upscaled")) category = "upscaled";
  else if (issues.includes("soft")) category = "soft";
  else if (eff >= RULES.cleanHighResEffectiveWidth) category = "clean_highres";
  else if (eff >= RULES.cleanStandardEffectiveWidth) category = "clean_standard";
  else category = "clean_downscaled";

  return { category, issues };
}

/**
 * Compare two versions of the same logical chapter. Broken files never win;
 * within a category the wider effective image wins, then fewer artifacts.
 */
export function compareVersions(a: VersionQuality, b: VersionQuality): number {
  const ar = CATEGORY_RANK[a.category] ?? -1;
  const br = CATEGORY_RANK[b.category] ?? -1;
  if (ar !== br) return br - ar;
  const ae = a.effectiveWidthMedian ?? -1;
  const be = b.effectiveWidthMedian ?? -1;
  if (ae !== be) return be - ae;
  const aw = a.blockinessWorst ?? 99;
  const bw = b.blockinessWorst ?? 99;
  if (aw !== bw) return aw - bw;
  const al = a.legibilityMedian ?? -1;
  const bl = b.legibilityMedian ?? -1;
  if (al !== bl) return bl - al;
  const an = a.widthMedian ?? -1;
  const bn = b.widthMedian ?? -1;
  return bn - an;
}

/** Pick the exemplar image inside one chapter, preferring clean content pages. */
export function compareImages(a: ImageQuality, b: ImageQuality): number {
  const ai = imageIssues(a).length;
  const bi = imageIssues(b).length;
  if (ai !== bi) return ai - bi;
  if (a.effectiveWidth !== b.effectiveWidth) return b.effectiveWidth - a.effectiveWidth;
  if (a.blockiness !== b.blockiness) return a.blockiness - b.blockiness;
  if (a.legibility !== b.legibility) return b.legibility - a.legibility;
  if (a.acutance !== b.acutance) return b.acutance - a.acutance;
  return a.pageIndex - b.pageIndex;
}
