#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { runCalibration } from "./calibration.ts";
import { getArchives, logRun, openDb } from "./db.ts";
import { METRIC_VERSION } from "./quality-rules.ts";
import { writeReport } from "./report.ts";
import { scanLibrary } from "./scanner.ts";
import { scoreLibrary } from "./scorer.ts";

const DEFAULT_LIBRARY = path.join(
  os.homedir(),
  "Library/Containers/dev.faizandurrani.moe.paperback.app/Data/Documents/finished_downloads",
);
const DEFAULT_DB = "data/quality.sqlite";

const HELP = `manga-quality — local quality analysis for Paperback CBZ downloads

Usage:
  manga-quality scan      [--library <dir>] [--db <file>] [--force]
  manga-quality score     [--db <file>] [--workers <n>] [--max-samples <n>] [--force]
  manga-quality calibrate [--db <file>] [--out <dir>] [--limit <n>] [--extension <name>]
  manga-quality report    [--db <file>] [--out <dir>] [--no-previews]

Defaults:
  --library  ${DEFAULT_LIBRARY}
  --db       ${DEFAULT_DB}
  --out      reports/latest (report), reports/calibration (calibrate)
  --workers  min(4, CPU count - 1)
  --max-samples 9 interior content images per chapter

The library is read-only. SQLite state, reports, previews and calibration assets
are written only under the project's data/ and reports/ directories.
Metric version: ${METRIC_VERSION}
`;

function intOpt(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) throw new Error(`--${name} must be a positive number`);
  return Math.floor(n);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    process.stdout.write(HELP);
    return;
  }
  if (command === "--version" || command === "-v") {
    process.stdout.write(`${METRIC_VERSION}\n`);
    return;
  }
  const parsed = parseArgs({
    args: rest,
    options: {
      library: { type: "string" },
      db: { type: "string" },
      out: { type: "string" },
      force: { type: "boolean", default: false },
      workers: { type: "string" },
      "max-samples": { type: "string" },
      limit: { type: "string" },
      extension: { type: "string" },
      "no-previews": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
    allowPositionals: true,
  });
  const opts = parsed.values;
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }
  const library = path.resolve(opts.library ?? DEFAULT_LIBRARY);
  const dbPath = path.resolve(opts.db ?? DEFAULT_DB);
  const startedAt = new Date().toISOString();

  if (command === "scan") {
    const db = openDb(dbPath);
    try {
      console.log(`Scanning ${library}`);
      const summary = await scanLibrary(library, db, { force: opts.force === true, log: console.log });
      logRun(db, "scan", startedAt, summary);
      console.log(`Scan complete: ${summary.scanned} scanned, ${summary.skippedUnchanged} unchanged, ${summary.invalid} invalid, ${summary.pages} page entries, ${summary.imageErrors} image error(s) in ${(summary.durationMs / 1000).toFixed(1)}s.`);
    } finally {
      db.close();
    }
    return;
  }

  if (command === "score") {
    const db = openDb(dbPath);
    try {
      const summary = await scoreLibrary(db, {
        workers: opts.workers ? intOpt(opts.workers, 4, "workers") : undefined,
        maxSamples: opts["max-samples"] ? intOpt(opts["max-samples"], 9, "max-samples") : undefined,
        force: opts.force === true,
        log: console.log,
      });
      logRun(db, "score", startedAt, summary);
      console.log(`Score complete: ${summary.scored} scored, ${summary.failed} failed, ${summary.skipped} already current, in ${(summary.durationMs / 1000).toFixed(1)}s.`);
    } finally {
      db.close();
    }
    return;
  }

  if (command === "calibrate") {
    const db = openDb(dbPath);
    try {
      const outDir = path.resolve(opts.out ?? "reports/calibration");
      const report = await runCalibration(getArchives(db), {
        outDir,
        limit: opts.limit ? intOpt(opts.limit, 4, "limit") : undefined,
        extension: opts.extension,
        log: console.log,
      });
      logRun(db, "calibrate", startedAt, { outDir, summary: report.summary });
      console.log(`Calibration ${report.summary.pass ? "PASSED" : "NEEDS ATTENTION"}: ${report.summary.checksPassed}/${report.summary.checksTotal} checks passed. Wrote ${path.join(outDir, "calibration.md")}`);
      if (!report.summary.pass) process.exitCode = 2;
    } finally {
      db.close();
    }
    return;
  }

  if (command === "report") {
    const db = openDb(dbPath);
    try {
      const outDir = path.resolve(opts.out ?? "reports/latest");
      const data = await writeReport(db, { outDir, previews: opts["no-previews"] !== true, log: console.log });
      logRun(db, "report", startedAt, { outDir, totals: data.totals });
      console.log(`Report: ${data.totals.scoredVersions} scored versions, ${data.totals.logicalChapters} logical chapters, ${data.totals.duplicateGroups} duplicated chapter group(s).`);
    } finally {
      db.close();
    }
    return;
  }

  throw new Error(`unknown command '${command}'. Run manga-quality --help.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
