# manga-quality

Local, read-only quality analysis for Paperback CBZ downloads.

It scans a library laid out as `Extension/SerieId/Chapter.cbz`, measures width and image quality on several interior pages, writes one compact result per downloaded version, selects the best version of each logical chapter, and produces paired comparisons for duplicated chapters.

The original CBZ files are never modified. The only images copied out of the library are small exemplar preview crops under `reports/`.

## Requirements

- Node.js **26 or newer** (native TypeScript execution and built-in `node:sqlite`)
- No ImageMagick or Python dependency. Decoding and resampling use the native `sharp`/libvips bindings.

```bash
npm install
npm test
```

## Quick start

The default library is:

```text
~/Library/Containers/dev.faizandurrani.moe.paperback.app/Data/Documents/finished_downloads
```

Run the pipeline:

```bash
npm run scan
npm run score
npm run calibrate
npm run report
```

Or invoke the CLI directly:

```bash
node src/cli.ts scan      [--library <dir>] [--db data/quality.sqlite] [--force]
node src/cli.ts score     [--db data/quality.sqlite] [--workers 4] [--max-samples 9] [--force]
node src/cli.ts calibrate [--db data/quality.sqlite] [--out reports/calibration] [--limit 4] [--extension Comix]
node src/cli.ts report    [--db data/quality.sqlite] [--out reports/latest] [--no-previews]
```

- `scan` indexes every CBZ and every page header. Unchanged, previously valid archives are skipped unless `--force` is used.
- `score` analyses archives that have no current metric version, or all archives with `--force`. A changed archive is invalidated by `scan` and scored again.
- `calibrate` builds a known-degradation ladder from real interior pages and checks the metric proxies. It exits with status 2 if a check fails.
- `report` writes Markdown/JSON/CSV reports and exemplar previews.

State is written to `data/quality.sqlite`; reports go to `reports/`. Both are gitignored. `--db :memory:` also works for experiments.

## What is collected

Each archive row stores:

- extension (top-level folder, authoritative), series ID (second folder, authoritative), volume/chapter, source record ID (second-to-last bracketed token), logical chapter key
- raw filename, parsed bracket fields, parse confidence and warnings
- archive size, SHA-256, page count, image count, integrity errors
- per-page technical metadata: format/codec, lossless flag, width, height, alpha, JPEG chroma subsampling, compressed bytes, page hash, error

Each scored version stores only a chapter summary and one best exemplar image result. Per-image metrics for the other samples are discarded after aggregation. `sampled_pages` and `skipped` remain for reproducibility.

A logical chapter is `seriesId | volume-or-0 | chapter`. Missing volume and `V0` are treated as the same logical volume. The first image is always excluded from sampling. When a chapter has at least eight images, the last image is also excluded as a probable end-credit/ad page.

## Width-only resolution model

Height is never compared, ranked, or categorised. It is kept in page metadata because it is needed to locate sample tiles and crop previews.

The resolution dimensions are:

- **width**: native pixel width (`widthMedian`, `widthFloor`, `widthMax`)
- **effective width**: `width * acutance / 0.72`, clamped to `[20% of width, width]`
- **upscale ratio**: `width / effective width`
- **effective floor**: the minimum effective width across the sampled content images

Width alone is not enough for ranking because a 1,600 px upscale of 800 px art has more pixels but no more real detail. `0.72` is the reference acutance of clean native artwork in the calibration set (`REFERENCE_ACUTANCE` in `src/metrics.ts`). Acutance is content-sensitive, so effective width is an estimate and a softness signal, not a claim of the original source resolution.

## Quality dimensions

| dimension | how it works | direction |
|---|---|---|
| `detailScore` | fraction of pixel-scale total variation removed by a 5x5 low-pass; detects blur/upscaling | higher = more fine detail |
| `acutance` | mean Laplacian magnitude divided by mean gradient magnitude; drives effective width | higher = crisper edges |
| `legibility` | 90th percentile of Laplacian magnitude / 128; small-structure microcontrast, a text-legibility proxy | higher = stronger small strokes |
| `blockiness` | periodic gradient discontinuity on the 8x8 and 16x16 grids, measured on both axes and combined with `min` so one-axis panel borders/speed lines do not create false blocking | higher = more grid artifacts |
| `chromaDefinition` | chroma acutance from 2x2-sampled chroma; `null` for grayscale art | higher = colour boundaries retain definition |
| `banding` | zero-step × jump-step rate in smooth gradients | higher = more contour/banding risk (heuristic) |
| `clippedFraction` | fraction of luma at extreme black/white | diagnostic, content-dependent |
| codec/lossless | sniffed from file bytes (`VP8 ` vs `VP8L`, JPEG, PNG, GIF), not filename | diagnostic |
| integrity | ZIP listing/read errors, decode failures, image metadata failures, duplicate archive hashes | errors always rank below clean files |

`blockiness` primarily detects 8x8 JPEG-style grids. That includes JPEG artifacts inherited by a WebP that was produced from a JPEG. Low-quality native WebP compression is mostly reflected by softening and lower legibility rather than blockiness.

File size is never used for ranking. There is no hidden single “quality score”: reports show the dimensions, and version selection is a transparent rule.

## Categories

A version is classified in this priority order:

| category | rule |
|---|---|
| `broken` | archive/zip error, any page read/metadata error recorded by `scan` (even if the bad page was not sampled), no analysable interior images, or a sampled image fails to decode |
| `low_resolution` | median effective width < 620 px |
| `blocky` | median sampled blockiness ≥ 0.28 **and** upper-quartile (p75) blockiness ≥ 0.32 |
| `upscaled` | upscale ratio ≥ 1.35 |
| `soft` | upscale ratio ≥ 1.18 (but below the upscaled threshold) |
| `clean_highres` | median effective width ≥ 1000 px, none of the above |
| `clean_standard` | median effective width ≥ 800 px, none of the above |
| `clean_downscaled` | remaining clean versions (620–799 px effective width) |

An image-level blockiness of 0.30 is used only when choosing the best exemplar image, so a single bad page is not chosen as the chapter representative.

For duplicate versions of the same logical chapter, `compareVersions` orders by category tier, then effective width, lower blockiness, higher legibility, and raw width. Broken files never win. Every version summary is retained so losing versions can be compared.

## Sampling

1. Page names are sorted naturally (`2-…` before `10-…`); obvious non-page entries such as `ComicInfo.xml`, hidden files and `__MACOSX` are ignored.
2. The first image is always excluded.
3. If there are at least eight images, the last image is also excluded.
4. A pool of evenly spaced interior pages (at least 12, or `3 * maxSamples`) is read. Up to `maxSamples` (default 9) analysable content images are scored.
5. Blank pages (luma std < 5.5 and range < 32), tiny images (< 200 px wide) and horizontal banners (height < 35% of width) are skipped. Skipped pages are recorded, and later candidates replace them.
6. Tall strips (height > 2.2 × width) are split into 3 or 5 square tiles spread along the strip. A 5x-as-tall strip gets 5 tiles. Page metrics are medians over the tiles; width is the strip's width.
7. The chapter summary uses the median across sampled images, with p25 legibility / p75 blockiness as floor/worst measures.
8. The best exemplar image is selected from the sampled content images.

This makes a 15,000 px strip and a chapter stored as 200 sliced images produce comparable chapter summaries instead of letting page packaging dominate.

## Reports and best-of selection

`report` writes:

- `report.md` — human-readable report: summary, extension table, best version per logical chapter, duplicate chapter comparisons, informative source-record groups, category counts, data-quality warnings
- `chapters.csv` — all scored versions with all summary fields
- `best_chapters.csv` — one winning version per logical chapter
- `extensions.csv`, `source_records.csv` — grouped descriptive statistics
- `report.json` — structured data behind the report
- `previews/<archiveId>-p<pageIndex>.jpg` — 420 px exemplar crops (disable with `--no-previews`)

### How to read extension and source comparisons

The extension table is descriptive, not causal. Extensions serve different series, scan groups and artwork, and those factors affect every metric.

The strongest available comparison is a duplicated logical chapter:

- **Same chapter, same extension, different source record**: paired source comparison within one delivery route.
- **Same chapter, different extensions**: paired delivery comparison only if it can be established that the artwork is the same. The tool currently reports these as cross-extension logical duplicates, not as confirmed same-artwork comparisons.
- A source record is the bracketed token before the series ID. Its meaning differs by extension (in the current sample it acts like an alternate-provider ID in one extension and changes every chapter in others). Do not interpret source-record groups as scanlation groups without confirming the extension's semantics.

Attribution to “source” versus “website” needs overlap. If there is no duplicate chapter, the report says so instead of guessing. Local files alone can show where quality plateaus; proving who caused the plateau requires same-artwork pairing or an upstream reference.

## Calibration

`calibrate` selects one scored archive per extension (or `--limit`/`--extension`), extracts a textured, text-bearing square from its best interior page, and generates a known ladder:

- lossless native reference
- resampled-only downscales to 90%, 80%, 70%, 60%
- 1.25x, 1.5x, 1.75x, 2.0x Lanczos enlargements delivered as WebP q90
- WebP compression ladder q90 → q5 at fixed width
- JPEG compression ladder q90 → q15 at fixed width

Ten checks per reference verify:

- native art is not flagged as upscaled
- each lossless downscale keeps its true pixel width and effective ratio
- 1.5x and 2x enlargements lose effective-width credit
- WebP legibility and/or detail ranks higher quality above lower quality
- clean WebP is not flagged blocky
- JPEG blockiness rises as quality falls (Spearman rank check)

Outputs are `calibration.json`, `calibration.md`, and one `*-ladder.jpg` contact sheet per reference (native, 2x upscale, WebP q5, JPEG q15). `REFERENCE_ACUTANCE` was set using these checks and real sample pages.

Calibration ladders are exported as JPEG/WebP in addition to the lossless source, so a ladder is a test of the whole proxy pipeline against known relative degradation, not a laboratory reference-quality implementation.

## Tests

```bash
npm run typecheck
npm test
```

19 tests cover filename parsing, folder mismatch handling, natural sort, logical chapter keys, category/selection rules, width/upscale behaviour, JPEG blockiness, blank/banner skipping, strip tiling, ZIP/CBZ reading, corrupt archives/pages, incremental rescan/rescore, a full scan → score → duplicate best-of → preview → report pipeline, CSV row counts and Spearman calibration math. Tests use generated synthetic artwork and CBZs; no library pages are needed.

## Known limitations

- No-reference metrics are content-sensitive proxies. Compare similar art and use paired duplicates for decisions; calibrate after changing `REFERENCE_ACUTANCE` or thresholds.
- Legibility is not OCR accuracy. No text recognition is run.
- Page filtering uses blank/banner heuristics plus positional credit exclusions. It is not a learned ad/credits classifier; mid-chapter watermarked pages remain content.
- Cross-extension same-artwork matching is not implemented yet.
- Category thresholds are versioned in `src/quality-rules.ts` and encoded in `METRIC_VERSION`; changing rules changes that version so `score` refreshes results.
- SQLite schema changes currently rely on a fresh database; there is no migration history yet. If a later version changes the schema, delete `data/quality.sqlite` and rerun `scan` and `score` — the database is fully rebuildable from the read-only library.
