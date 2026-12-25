import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import path from "node:path";
import { openDb, getArchives, rowToQuality } from "../src/db.ts";
import { scanLibrary } from "../src/scanner.ts";
import { scoreLibrary } from "../src/scorer.ts";
import { writeReport } from "../src/report.ts";
import { makeChapterPages, makeTempDir, writeCbz } from "./helpers.ts";

test("end-to-end: scan, score, choose best duplicate, report, and rerun incrementally", async () => {
  const root = await makeTempDir();
  const dbPath = path.join(root, "quality.sqlite");
  const library = path.join(root, "finished_downloads");
  const outDir = path.join(root, "report");
  try {
    const seriesDir = path.join(library, "TestExt", "SER123");
    const highPages = await makeChapterPages({
      count: 12, width: 800, height: 1100, format: "webp", quality: 92,
      includeFirstCredit: true, lastBlank: true, seed: 10,
    });
    const lowPages = await makeChapterPages({
      count: 12, width: 420, height: 560, format: "png",
      includeFirstCredit: true, lastBlank: true, seed: 20,
    });
    const chapter2Pages = await makeChapterPages({
      count: 10, width: 800, height: 1100, format: "webp", quality: 92,
      includeFirstCredit: true, lastBlank: true, seed: 30,
    });
    await writeCbz(path.join(seriesDir, "[TestExt]-V0-C1-[srcHIGH]-[SER123].cbz"), highPages);
    await writeCbz(path.join(seriesDir, "[TestExt]-V0-C1-[srcLOW]-[SER123].cbz"), lowPages);
    await writeCbz(path.join(seriesDir, "[TestExt]-V0-C2-[srcC2]-[SER123].cbz"), chapter2Pages);

    const db = openDb(dbPath);
    try {
      const scan1 = await scanLibrary(library, db, { force: true });
      assert.equal(scan1.discovered, 3);
      assert.equal(scan1.scanned, 3);
      assert.equal(scan1.invalid, 0);
      const rows1 = getArchives(db);
      assert.equal(rows1.length, 3);
      const highRow = rows1.find((r) => r.source_record_id === "srcHIGH");
      const lowRow = rows1.find((r) => r.source_record_id === "srcLOW");
      assert.ok(highRow && lowRow);
      assert.equal(highRow.logical_key, "SER123|0|1");
      assert.equal(lowRow.logical_key, "SER123|0|1");
      assert.equal(highRow.zip_ok, 1);
      assert.equal(highRow.page_count, 12);
      assert.equal(highRow.image_count, 12);

      const score1 = await scoreLibrary(db, { workers: 1, maxSamples: 4, force: true });
      assert.equal(score1.scored, 3);
      assert.equal(score1.failed, 0);

      const rows2 = getArchives(db);
      const high = rows2.find((r) => r.source_record_id === "srcHIGH")!;
      const low = rows2.find((r) => r.source_record_id === "srcLOW")!;
      assert.equal(high.status, "scored");
      assert.equal(low.status, "scored");
      assert.ok(high.category?.startsWith("clean_"), `unexpected high category ${high.category}`);
      assert.equal(low.category, "low_resolution");
      const highQ = rowToQuality(high);
      const lowQ = rowToQuality(low);
      assert.equal(highQ.widthMedian, 800);
      assert.ok(highQ.effectiveWidthMedian !== null && highQ.effectiveWidthMedian >= 760);
      assert.ok(highQ.sampledPages.length >= 3 && highQ.sampledPages.length <= 4);
      assert.ok(!highQ.sampledPages.includes(0), "first image must never be sampled");
      assert.ok(!highQ.sampledPages.includes(11), "probable end-credit page must be skipped");
      assert.ok(highQ.best !== null && highQ.best.pageIndex >= 1);
      assert.equal(lowQ.widthMedian, 420);

      const report = await writeReport(db, { outDir });
      assert.equal(report.totals.scoredVersions, 3);
      assert.equal(report.totals.logicalChapters, 2);
      assert.equal(report.totals.duplicateGroups, 1);
      assert.equal(report.totals.sameExtensionPairs, 1);
      assert.equal(report.duplicates.length, 1);
      assert.equal(report.duplicates[0].winnerArchiveId, high.id);
      assert.deepEqual(report.duplicates[0].sourceRecords, ["srcHIGH", "srcLOW"]);
      assert.equal(report.bestChapters.length, 2);
      const bestC1 = report.bestChapters.find((b) => b.view.row.logical_key === "SER123|0|1")!;
      assert.equal(bestC1.view.row.id, high.id);
      assert.ok(bestC1.view.preview);
      const previewStat = await fsp.stat(path.join(outDir, bestC1.view.preview!));
      assert.ok(previewStat.size > 1000);

      const markdown = await fsp.readFile(path.join(outDir, "report.md"), "utf8");
      assert.match(markdown, /Duplicate chapter comparisons/);
      assert.match(markdown, /SER123/);
      assert.match(markdown, /\*\*best\*\*/);
      const json = JSON.parse(await fsp.readFile(path.join(outDir, "report.json"), "utf8"));
      assert.equal(json.totals.logicalChapters, 2);
      const bestCsv = await fsp.readFile(path.join(outDir, "best_chapters.csv"), "utf8");
      assert.equal(bestCsv.trim().split("\n").length, 3); // header + 2 chapters
      const chapterCsv = await fsp.readFile(path.join(outDir, "chapters.csv"), "utf8");
      assert.equal(chapterCsv.trim().split("\n").length, 4); // header + 3 versions

      const scan2 = await scanLibrary(library, db, { force: false });
      assert.equal(scan2.skippedUnchanged, 3);
      assert.equal(scan2.scanned, 0);
      const score2 = await scoreLibrary(db, { workers: 1, maxSamples: 4, force: false });
      assert.equal(score2.candidates, 0);
      assert.equal(score2.skipped, 3);
    } finally {
      db.close();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("scan records corrupt pages and invalid archives without crashing", async () => {
  const root = await makeTempDir();
  const dbPath = path.join(root, "quality.sqlite");
  try {
    const seriesDir = path.join(root, "lib", "ExtA", "SER1");
    const goodImage = (await makeChapterPages({ count: 4, width: 600, height: 800 }))[0].data;
    await writeCbz(path.join(seriesDir, "[ExtA]-V0-C1-[s1]-[SER1].cbz"), [
      { name: "0-a", data: goodImage },
      { name: "1-b", data: goodImage },
      { name: "2-c", data: goodImage },
      { name: "3-d", data: goodImage },
      { name: "4-e", data: "this is not an image" },
    ]);
    await fsp.mkdir(path.dirname(path.join(seriesDir, "[ExtA]-V0-C2-[s2]-[SER1].cbz")), { recursive: true });
    await fsp.writeFile(path.join(seriesDir, "[ExtA]-V0-C2-[s2]-[SER1].cbz"), "not a zip at all");
    const db = openDb(dbPath);
    try {
      const scan = await scanLibrary(path.join(root, "lib"), db, { force: true });
      assert.equal(scan.scanned, 2);
      assert.equal(scan.invalid, 1); // only the non-ZIP file; the valid ZIP has one bad page
      assert.equal(scan.imageErrors, 2);
      const rows = getArchives(db);
      const c1 = rows.find((r) => r.chapter === "1")!;
      const c2 = rows.find((r) => r.chapter === "2")!;
      assert.equal(c1.zip_ok, 1);
      assert.equal(c1.error_count, 1);
      assert.equal(c2.zip_ok, 0);
      const score = await scoreLibrary(db, { workers: 1, maxSamples: 2, force: true });
      assert.equal(score.failed, 0); // unreadable content is recorded as a broken quality result
      const rows2 = getArchives(db);
      const c1After = rows2.find((r) => r.chapter === "1")!;
      // The corrupt page was not among the two sampled pages, but the archive
      // integrity error must still prevent this version from winning.
      assert.equal(c1After.status, "scored");
      assert.equal(c1After.category, "broken");
      assert.match(c1After.issues ?? "", /integrity_error/);
      const c2After = rows2.find((r) => r.chapter === "2")!;
      assert.equal(c2After.status, "error");
      assert.equal(c2After.category, "broken");
    } finally {
      db.close();
    }
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
