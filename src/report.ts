import fsp from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readCbzEntries } from "./archive.ts";
import { getArchives, rowToQuality, type ArchiveRow } from "./db.ts";
import { writePreview } from "./preview.ts";
import { compareVersions } from "./quality-rules.ts";
import type { VersionQuality } from "./types.ts";

export interface VersionView {
  row: ArchiveRow;
  q: VersionQuality;
  preview: string | null;
}

export interface ReportOptions {
  outDir: string;
  previews?: boolean;
  log?: (msg: string) => void;
}

export interface ExtensionSummary {
  extension: string;
  versions: number;
  logicalChapters: number;
  series: number;
  medianWidth: number | null;
  medianEffectiveWidth: number | null;
  medianDetail: number | null;
  medianAcutance: number | null;
  medianLegibility: number | null;
  medianBlockinessWorst: number | null;
  medianChromaDefinition: number | null;
  pctClean: number | null;
  categoryCounts: Record<string, number>;
  codecs: string[];
}

export interface SourceSummary extends ExtensionSummary {
  sourceRecordId: string | null;
}

export interface DuplicateGroup {
  logicalKey: string;
  seriesId: string;
  volume: string | null;
  chapter: string | null;
  extensions: string[];
  sourceRecords: string[];
  versions: VersionView[];
  winnerArchiveId: number;
}

export interface ReportData {
  generatedAt: string;
  totals: {
    scannedArchives: number;
    scoredVersions: number;
    unscoredVersions: number;
    logicalChapters: number;
    extensions: number;
    series: number;
    duplicateGroups: number;
    sameExtensionPairs: number;
    crossExtensionPairs: number;
    parseWarnings: number;
    integrityErrors: number;
    exactDuplicateFiles: number;
  };
  extensions: ExtensionSummary[];
  sources: SourceSummary[];
  bestChapters: { view: VersionView; candidates: VersionView[] }[];
  duplicates: DuplicateGroup[];
  categoryCounts: Record<string, number>;
  unscored: { id: number; extension: string; filename: string; status: string | null }[];
  parseWarnings: { id: number; extension: string; filename: string; notes: string[] }[];
}

function med(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function round(v: number | null, digits = 2): number | null {
  return v === null ? null : Number(v.toFixed(digits));
}

function fmt(v: number | null | undefined, digits = 0): string {
  return v === null || v === undefined ? "–" : v.toFixed(digits);
}

function pct(n: number, d: number): string {
  return d === 0 ? "–" : `${((n / d) * 100).toFixed(0)}%`;
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const s = typeof value === "string" ? value : typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  return [headers.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n") + "\n";
}

function mdCell(value: unknown): string {
  return String(value ?? "–").replace(/\|/g, "\\|").replace(/\n/g, " ");
}

function summarizeGroup(views: VersionView[], keyName: "extension" | "source"): ExtensionSummary | SourceSummary {
  const scored = views.filter((v) => v.q.status === "scored");
  const categories: Record<string, number> = {};
  for (const v of scored) categories[v.q.category] = (categories[v.q.category] ?? 0) + 1;
  const clean = scored.filter((v) => v.q.category.startsWith("clean_")).length;
  const base: ExtensionSummary = {
    extension: views[0]?.row.extension ?? "",
    versions: views.length,
    logicalChapters: new Set(views.map((v) => v.row.logical_key)).size,
    series: new Set(views.map((v) => v.row.series_id)).size,
    medianWidth: round(med(scored.map((v) => v.q.widthMedian).filter((x): x is number => x !== null)), 0),
    medianEffectiveWidth: round(med(scored.map((v) => v.q.effectiveWidthMedian).filter((x): x is number => x !== null)), 0),
    medianDetail: round(med(scored.map((v) => v.q.detailScoreMedian).filter((x): x is number => x !== null)), 3),
    medianAcutance: round(med(scored.map((v) => v.q.acutanceMedian).filter((x): x is number => x !== null)), 2),
    medianLegibility: round(med(scored.map((v) => v.q.legibilityMedian).filter((x): x is number => x !== null)), 3),
    medianBlockinessWorst: round(med(scored.map((v) => v.q.blockinessWorst).filter((x): x is number => x !== null)), 2),
    medianChromaDefinition: round(med(scored.map((v) => v.q.chromaDefinitionMedian).filter((x): x is number => x !== null)), 2),
    pctClean: scored.length ? Math.round((clean / scored.length) * 100) : null,
    categoryCounts: categories,
    codecs: [...new Set(scored.flatMap((v) => v.q.codecs))].sort(),
  };
  if (keyName === "source") {
    return { ...base, sourceRecordId: views[0]?.row.source_record_id ?? null } as SourceSummary;
  }
  return base;
}

function sortSummary<T extends ExtensionSummary>(a: T, b: T): number {
  if (a.versions !== b.versions) return b.versions - a.versions;
  const byExtension = a.extension.localeCompare(b.extension);
  if (byExtension !== 0) return byExtension;
  const as = "sourceRecordId" in a ? String(a.sourceRecordId ?? "") : "";
  const bs = "sourceRecordId" in b ? String(b.sourceRecordId ?? "") : "";
  return as.localeCompare(bs);
}

function compareLogicalKeys(a: string, b: string): number {
  const [as = "", av = "", ac = ""] = a.split("|");
  const [bs = "", bv = "", bc = ""] = b.split("|");
  if (as !== bs) return as.localeCompare(bs);
  const an = Number(av), bn = Number(bv);
  if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) return an - bn;
  if (av !== bv) return av.localeCompare(bv);
  const acn = Number(ac), bcn = Number(bc);
  if (Number.isFinite(acn) && Number.isFinite(bcn) && acn !== bcn) return acn - bcn;
  return ac.localeCompare(bc);
}

export function buildReportData(rows: ArchiveRow[], generatedAt = new Date().toISOString()): ReportData {
  const views: VersionView[] = rows
    .filter((r) => r.status !== null)
    .map((row) => ({ row, q: rowToQuality(row), preview: null }));
  const unscored = rows
    .filter((r) => r.status === null)
    .map((r) => ({ id: r.id, extension: r.extension, filename: r.filename, status: r.status }));
  const byLogical = new Map<string, VersionView[]>();
  for (const v of views) {
    const list = byLogical.get(v.row.logical_key) ?? [];
    list.push(v);
    byLogical.set(v.row.logical_key, list);
  }

  const bestChapters: ReportData["bestChapters"] = [];
  const duplicates: DuplicateGroup[] = [];
  for (const [logicalKey, list] of [...byLogical.entries()].sort((a, b) => compareLogicalKeys(a[0], b[0]))) {
    const sorted = [...list].sort((a, b) => {
      const c = compareVersions(a.q, b.q);
      return c !== 0 ? c : a.row.id - b.row.id;
    });
    bestChapters.push({ view: sorted[0], candidates: sorted });
    if (list.length > 1) {
      const extensions = [...new Set(list.map((v) => v.row.extension))].sort();
      const sourceRecords = [...new Set(list.map((v) => v.row.source_record_id ?? "–"))].sort();
      duplicates.push({
        logicalKey,
        seriesId: list[0].row.series_id,
        volume: list[0].row.volume,
        chapter: list[0].row.chapter,
        extensions,
        sourceRecords,
        versions: [...list].sort((a, b) => a.row.id - b.row.id),
        winnerArchiveId: sorted[0].row.id,
      });
    }
  }

  const byExtension = new Map<string, VersionView[]>();
  const bySource = new Map<string, VersionView[]>();
  for (const v of views) {
    const e = byExtension.get(v.row.extension) ?? [];
    e.push(v);
    byExtension.set(v.row.extension, e);
    const sk = `${v.row.extension}\u0000${v.row.source_record_id ?? ""}`;
    const s = bySource.get(sk) ?? [];
    s.push(v);
    bySource.set(sk, s);
  }
  const extensions = [...byExtension.values()].map((v) => summarizeGroup(v, "extension") as ExtensionSummary).sort(sortSummary);
  const sources = [...bySource.values()].map((v) => summarizeGroup(v, "source") as SourceSummary).sort(sortSummary);

  const categoryCounts: Record<string, number> = {};
  for (const v of views) categoryCounts[v.q.category] = (categoryCounts[v.q.category] ?? 0) + 1;

  const shaCounts = new Map<string, number>();
  for (const row of rows) if (row.sha256) shaCounts.set(row.sha256, (shaCounts.get(row.sha256) ?? 0) + 1);
  const exactDuplicateFiles = [...shaCounts.values()].filter((n) => n > 1).length;
  const parseWarnings = rows
    .map((r) => ({ notes: JSON.parse(r.parse_notes || "[]") as string[], row: r }))
    .filter((x) => x.row.parse_confidence < 1 && x.notes.length > 0)
    .map((x) => ({ id: x.row.id, extension: x.row.extension, filename: x.row.filename, notes: x.notes }));

  const multiVersionGroups = duplicates;
  const sameExtensionPairs = multiVersionGroups.filter((g) => g.extensions.length === 1).length;
  const crossExtensionPairs = multiVersionGroups.filter((g) => g.extensions.length > 1).length;

  return {
    generatedAt,
    totals: {
      scannedArchives: rows.length,
      scoredVersions: views.length,
      unscoredVersions: unscored.length,
      logicalChapters: byLogical.size,
      extensions: new Set(views.map((v) => v.row.extension)).size,
      series: new Set(views.map((v) => `${v.row.extension}\u0000${v.row.series_id}`)).size,
      duplicateGroups: duplicates.length,
      sameExtensionPairs,
      crossExtensionPairs,
      parseWarnings: parseWarnings.length,
      integrityErrors: rows.reduce((s, r) => s + r.error_count, 0),
      exactDuplicateFiles,
    },
    extensions,
    sources,
    bestChapters,
    duplicates,
    categoryCounts,
    unscored,
    parseWarnings,
  };
}

const CATEGORY_ORDER = ["clean_highres", "clean_standard", "clean_downscaled", "soft", "upscaled", "blocky", "low_resolution", "broken"];

const CATEGORY_NOTES: [string, string][] = [
  ["clean_highres", "≥1000 px effective width; no major issue detected."],
  ["clean_standard", "≥800 px effective width; no major issue detected."],
  ["clean_downscaled", "620–799 px effective width; clean edges but below the standard tier."],
  ["soft", "Effective width is ≥18% below pixel width: soft or mildly upscaled art."],
  ["upscaled", "Effective width is ≥35% below pixel width: strong upscaling/softness signature."],
  ["blocky", "Median two-axis grid-blocking ≥0.28 and upper-quartile ≥0.32; matches heavy JPEG-style blocking, including JPEG artifacts inherited inside WebP."],
  ["low_resolution", "Median effective width below 620 px."],
  ["broken", "Invalid archive, unreadable content, or no analysable interior pages."],
];

function summaryTable(summaries: (ExtensionSummary | SourceSummary)[], includeSource: boolean): string[] {
  const lines: string[] = [];
  lines.push(includeSource
    ? "| extension | source record | versions | chapters | median width | median eff. width | detail | acutance | legibility | blockiness (worst) | clean | codecs |"
    : "| extension | versions | logical chapters | works | median width | median eff. width | detail | acutance | legibility | blockiness (worst) | clean | codecs |");
  lines.push(includeSource
    ? "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|"
    : "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|");
  for (const s of summaries) {
    const cells = [
      s.extension,
      ...(includeSource ? ["sourceRecordId" in s ? s.sourceRecordId ?? "–" : "–"] : []),
      s.versions,
      s.logicalChapters,
      ...(!includeSource ? [s.series] : []),
      fmt(s.medianWidth),
      fmt(s.medianEffectiveWidth),
      fmt(s.medianDetail, 3),
      fmt(s.medianAcutance, 2),
      fmt(s.medianLegibility, 3),
      fmt(s.medianBlockinessWorst, 2),
      s.pctClean === null ? "–" : `${s.pctClean}%`,
      s.codecs.join(", ") || "–",
    ];
    lines.push(`| ${cells.map(mdCell).join(" | ")} |`);
  }
  return lines;
}

export function renderReportMarkdown(data: ReportData): string {
  const lines: string[] = [];
  lines.push("# Manga quality report", "");
  lines.push(`Generated: ${data.generatedAt}`, "");
  lines.push("This report is descriptive. Extension comparisons are confounded by which series and scanlations an extension serves; only duplicate logical chapters are paired comparisons.", "");

  lines.push("## Summary", "");
  const t = data.totals;
  lines.push(`- **${t.scoredVersions} scored versions** across **${t.logicalChapters} logical chapters**, **${t.extensions} extensions** and **${t.series} extension-scoped works**.`);
  lines.push(`- **${t.duplicateGroups} duplicated logical chapter group(s)**: ${t.sameExtensionPairs} within one extension (alternate source record) and ${t.crossExtensionPairs} across extensions (not yet verified as the same artwork).`);
  lines.push(`- ${t.parseWarnings} filename parse warning(s), ${t.integrityErrors} page/archive integrity error(s), ${t.exactDuplicateFiles} exact duplicate archive hash group(s).`);
  if (t.unscoredVersions > 0) lines.push(`- ${t.unscoredVersions} archive(s) have not been scored yet; run \`score\`.`);
  lines.push("");

  lines.push("## Extension comparison", "");
  lines.push(...summaryTable(data.extensions, false), "");
  lines.push("`detail` is the 5x5 detail response (higher is sharper at pixel scale), `acutance` drives the effective-width estimate, `legibility` is small-structure microcontrast, and `blockiness (worst)` is the upper-quartile grid discontinuity. These are content-sensitive proxies: compare similar art, and prefer the paired duplicate results below for attribution.", "");

  lines.push("## Best version per logical chapter", "");
  lines.push("The headline table keeps one winning version per logical chapter. Winning versions are shown with their exemplar preview where available.", "");
  lines.push("| chapter | winner | source record | category | width | eff. width | blockiness | legibility | preview |", "|---|---|---|---|---:|---:|---:|---:|---|");
  for (const b of data.bestChapters) {
    const v = b.view;
    const chapter = `${v.row.series_id.length > 18 ? v.row.series_id.slice(0, 16) + "…" : v.row.series_id} · V${v.row.volume ?? "?"} C${v.row.chapter ?? "?"}`;
    const alt = b.candidates.length > 1 ? ` (best of ${b.candidates.length})` : "";
    lines.push(`| ${mdCell(chapter)} | ${mdCell(v.row.extension + alt)} | ${mdCell(v.row.source_record_id ?? "–")} | ${mdCell(v.q.category)} | ${fmt(v.q.widthMedian)} | ${fmt(v.q.effectiveWidthMedian)} | ${fmt(v.q.blockinessWorst, 2)} | ${fmt(v.q.legibilityMedian, 3)} | ${v.preview ? `[crop](${v.preview})` : "–"} |`);
  }
  lines.push("");

  lines.push("## Duplicate chapter comparisons", "");
  if (data.duplicates.length === 0) {
    lines.push("No logical chapter has more than one downloaded version yet. Source-versus-website attribution cannot be tested until the same chapter arrives from multiple source records or extensions.", "");
  } else {
    for (const g of data.duplicates) {
      lines.push(`### ${g.seriesId} · V${g.volume ?? "?"} C${g.chapter ?? "?"}`, "");
      lines.push(`Extensions: ${g.extensions.join(", ")} · source records: ${g.sourceRecords.join(", ")}`, "");
      lines.push("| version | extension | source record | category | width | eff. width | detail | blockiness | legibility | codecs | preview |", "|---:|---|---|---|---:|---:|---:|---:|---:|---|---|");
      for (const v of g.versions) {
        lines.push(`| #${v.row.id}${v.row.id === g.winnerArchiveId ? " **best**" : ""} | ${mdCell(v.row.extension)} | ${mdCell(v.row.source_record_id ?? "–")} | ${mdCell(v.q.category)} | ${fmt(v.q.widthMedian)} | ${fmt(v.q.effectiveWidthMedian)} | ${fmt(v.q.detailScoreMedian, 3)} | ${fmt(v.q.blockinessWorst, 2)} | ${fmt(v.q.legibilityMedian, 3)} | ${v.q.codecs.join(", ")} | ${v.preview ? `[crop](${v.preview})` : "–"} |`);
      }
      const [first, second] = g.versions;
      if (first && second) {
        const dw = (second.q.widthMedian ?? 0) - (first.q.widthMedian ?? 0);
        const de = (second.q.effectiveWidthMedian ?? 0) - (first.q.effectiveWidthMedian ?? 0);
        lines.push("", `Difference (#${second.row.id} minus #${first.row.id}): width ${dw >= 0 ? "+" : ""}${dw.toFixed(0)} px, effective width ${de >= 0 ? "+" : ""}${de.toFixed(0)} px.`, "");
      }
    }
  }

  lines.push("## Source records", "");
  lines.push("A source record is the bracketed ID in the filename. Its meaning is not consistent across extensions: in some extensions it identifies an alternate provider; in others it changes every chapter. Groups with only one version are uninformative for source comparison and remain available in `source_records.csv`.", "");
  const multiSources = data.sources.filter((s) => s.versions >= 2);
  if (multiSources.length === 0) lines.push("No source record has more than one chapter yet.", "");
  else lines.push(...summaryTable(multiSources, true), "");

  lines.push("## Quality categories", "");
  lines.push("| category | versions | share | meaning |", "|---|---:|---:|---|");
  for (const cat of CATEGORY_ORDER) {
    const n = data.categoryCounts[cat] ?? 0;
    const note = CATEGORY_NOTES.find((c) => c[0] === cat)?.[1] ?? "";
    lines.push(`| ${cat} | ${n} | ${pct(n, data.totals.scoredVersions)} | ${note} |`);
  }
  lines.push("");

  if (data.parseWarnings.length > 0 || data.unscored.length > 0) {
    lines.push("## Data quality notes", "");
    for (const p of data.parseWarnings) lines.push(`- Parse warning #${p.id} \`${p.filename}\`: ${p.notes.join("; ")}`);
    for (const u of data.unscored) lines.push(`- Unscored #${u.id} ${u.extension} \`${u.filename}\``);
    lines.push("");
  }

  lines.push("## Files", "");
  lines.push("- `chapters.csv` — every scored version with all summary fields.");
  lines.push("- `best_chapters.csv` — the single winning version per logical chapter.");
  lines.push("- `extensions.csv`, `source_records.csv` — grouped descriptive statistics.");
  lines.push("- `report.json` — the structured data behind this report.");
  lines.push("- `previews/` — exemplar crops for visual audit; the only image files copied out of the library.");
  lines.push("");
  lines.push("Calibration evidence is generated separately by `manga-quality calibrate` (see `calibration.md` and calibration contact sheets).", "");
  return lines.join("\n");
}

export async function writeReport(db: DatabaseSync, options: ReportOptions): Promise<ReportData> {
  const log = options.log ?? (() => {});
  const outDir = path.resolve(options.outDir);
  await fsp.mkdir(outDir, { recursive: true });
  const rows = getArchives(db);
  const data = buildReportData(rows);
  const allViews = [...data.bestChapters.flatMap((b) => b.candidates)];

  if (options.previews !== false) {
    const previewDir = path.join(outDir, "previews");
    await fsp.mkdir(previewDir, { recursive: true });
    for (const v of allViews) {
      const best = v.q.best;
      if (!best) continue;
      const file = `previews/${v.row.id}-p${best.pageIndex}.jpg`;
      try {
        let buffer: Buffer | null = null;
        const read = await readCbzEntries(v.row.path, (_name, b) => { buffer = b; }, new Set([best.pageName]));
        if (!read.ok || !buffer) continue;
        await writePreview(buffer, path.join(outDir, file));
        v.preview = file;
      } catch (err) {
        log(`preview failed for #${v.row.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Markdown/CSV are written after previews so links are populated.
  await fsp.writeFile(path.join(outDir, "report.md"), renderReportMarkdown(data));
  await fsp.writeFile(path.join(outDir, "report.json"), JSON.stringify(data, null, 2));

  const chapterHeaders = [
    "archive_id", "extension", "series_id", "volume", "chapter", "logical_key", "source_record_id", "filename",
    "status", "category", "issues", "width_median", "width_floor", "width_max", "effective_width_median",
    "effective_width_floor", "upscale_ratio", "detail_score_median", "acutance_median", "legibility_median",
    "legibility_floor", "blockiness_median", "blockiness_worst", "hf_noise_median", "chroma_definition_median",
    "banding_worst", "color_ratio", "codecs", "sampled_count", "content_count", "best_page_index", "best_page_name",
    "sampled_pages", "skipped", "file_bytes", "page_count", "file_sha256", "zip_ok", "integrity_errors",
    "parse_confidence", "parse_notes", "error",
  ];
  const chapterRows = [...viewsSorted(allViews)].map(({ row: r, q }) => [
    r.id, r.extension, r.series_id, r.volume, r.chapter, r.logical_key, r.source_record_id, r.filename,
    q.status, q.category, q.issues.join(";"), q.widthMedian, q.widthFloor, q.widthMax, q.effectiveWidthMedian,
    q.effectiveWidthFloor, q.upscaleRatio, q.detailScoreMedian, q.acutanceMedian, q.legibilityMedian,
    q.legibilityFloor, q.blockinessMedian, q.blockinessWorst, q.hfNoiseMedian, q.chromaDefinitionMedian,
    q.bandingWorst, q.colorRatio, q.codecs.join(";"), q.sampledCount, q.contentCount, q.best?.pageIndex ?? null,
    q.best?.pageName ?? null, q.sampledPages.join(";"), q.skipped.map((s) => `${s.pageIndex}:${s.reason}`).join(";"),
    r.bytes, r.page_count, r.sha256, r.zip_ok, r.error_count, r.parse_confidence, r.parse_notes, q.error,
  ]);
  await fsp.writeFile(path.join(outDir, "chapters.csv"), toCsv(chapterHeaders, chapterRows));

  const bestHeaders = [
    "logical_key", "series_id", "volume", "chapter", "best_archive_id", "extension", "source_record_id", "category",
    "width_median", "effective_width_median", "blockiness_worst", "legibility_median", "candidate_count",
    "candidates", "filename", "preview",
  ];
  const bestRows = data.bestChapters.map((b) => [
    b.view.row.logical_key, b.view.row.series_id, b.view.row.volume, b.view.row.chapter, b.view.row.id,
    b.view.row.extension, b.view.row.source_record_id, b.view.q.category, b.view.q.widthMedian,
    b.view.q.effectiveWidthMedian, b.view.q.blockinessWorst, b.view.q.legibilityMedian, b.candidates.length,
    b.candidates.map((c) => `#${c.row.id}:${c.q.category}`).join(";"), b.view.row.filename, b.view.preview,
  ]);
  await fsp.writeFile(path.join(outDir, "best_chapters.csv"), toCsv(bestHeaders, bestRows));

  const summaryHeaders = [
    "extension", "source_record_id", "versions", "logical_chapters", "works", "median_width", "median_effective_width",
    "median_detail", "median_acutance", "median_legibility", "median_blockiness_worst", "median_chroma_definition",
    "pct_clean", "category_counts", "codecs",
  ];
  const toSummaryRows = (list: (ExtensionSummary | SourceSummary)[]) => list.map((s) => [
    s.extension, "sourceRecordId" in s ? s.sourceRecordId : null, s.versions, s.logicalChapters, s.series,
    s.medianWidth, s.medianEffectiveWidth, s.medianDetail, s.medianAcutance, s.medianLegibility,
    s.medianBlockinessWorst, s.medianChromaDefinition, s.pctClean, s.categoryCounts, s.codecs.join(";"),
  ]);
  await fsp.writeFile(path.join(outDir, "extensions.csv"), toCsv(summaryHeaders, toSummaryRows(data.extensions)));
  await fsp.writeFile(path.join(outDir, "source_records.csv"), toCsv(summaryHeaders, toSummaryRows(data.sources)));

  log(`Wrote ${path.join(outDir, "report.md")} (${data.totals.scoredVersions} versions, ${data.totals.logicalChapters} logical chapters; ${allViews.filter((v) => v.preview).length} previews)`);
  return data;
}

function viewsSorted(views: VersionView[]): VersionView[] {
  return [...views].sort((a, b) => a.row.id - b.row.id);
}
