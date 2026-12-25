import fsp from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import {
  discoverCbzFiles, errorMessage, inspectPageBuffer, listCbz, readCbzEntries, sha256File,
} from "./archive.ts";
import { upsertArchive, type ScanArchiveRecord } from "./db.ts";
import { logicalChapterKey, parseChapterFilename } from "./parse.ts";
import type { PageInput } from "./types.ts";

export interface ScanSummary {
  discovered: number;
  scanned: number;
  skippedUnchanged: number;
  invalid: number;
  pages: number;
  imageErrors: number;
  durationMs: number;
}

export interface ScanOptions {
  force?: boolean;
  log?: (message: string) => void;
}

export async function scanLibrary(root: string, db: DatabaseSync, options: ScanOptions = {}): Promise<ScanSummary> {
  const log = options.log ?? (() => {});
  const started = Date.now();
  const files = await discoverCbzFiles(root);
  const summary: ScanSummary = {
    discovered: files.length, scanned: 0, skippedUnchanged: 0, invalid: 0, pages: 0, imageErrors: 0, durationMs: 0,
  };
  const findExisting = db.prepare("SELECT id, bytes, mtime_ms, zip_ok, error_count FROM archives WHERE path = ?");

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    let stat;
    try {
      stat = await fsp.stat(file.path);
    } catch (err) {
      log(`[${i + 1}/${files.length}] stat failed: ${file.path}: ${errorMessage(err)}`);
      continue;
    }
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const existing = findExisting.get(file.path) as
      | { id: number; bytes: number; mtime_ms: number; zip_ok: number; error_count: number }
      | undefined;
    if (!options.force && existing && existing.bytes === stat.size && existing.mtime_ms === mtimeMs
      && existing.zip_ok === 1 && existing.error_count === 0) {
      summary.skippedUnchanged++;
      continue;
    }

    const parsed = parseChapterFilename(file.filename, file.extension, file.seriesDir);
    const listing = await listCbz(file.path);
    const sha256 = await sha256File(file.path).catch(() => null);
    const pages: PageInput[] = [];
    let readError: string | null = null;

    if (listing.ok) {
      const indexByName = new Map<string, number>();
      listing.names.forEach((name, idx) => indexByName.set(name, idx));
      const read = await readCbzEntries(file.path, async (name, buffer) => {
        const index = indexByName.get(name);
        if (index === undefined) return;
        pages.push(await inspectPageBuffer(index, name, buffer));
      });
      readError = read.error;
      for (const [name, err] of read.errors) {
        const index = indexByName.get(name);
        if (index === undefined) continue;
        pages.push({
          index, name, bytes: listing.sizes.get(name) ?? 0, isImage: false, format: null, codec: null,
          lossless: null, width: null, height: null, hasAlpha: null, chromaSubsampling: null, sha256: null, error: err,
        });
      }
      pages.sort((a, b) => a.index - b.index);
    }

    const errorCount = pages.filter((p) => p.error !== null || !p.isImage).length + (listing.ok ? 0 : 1);
    const imageCount = pages.filter((p) => p.isImage).length;
    const zipOk = listing.ok && readError === null;
    const scanError = listing.error ?? readError;
    const record: ScanArchiveRecord = {
      path: file.path,
      extension: file.extension,
      seriesId: file.seriesDir,
      seriesDir: file.seriesDir,
      volume: parsed.volume,
      chapter: parsed.chapter,
      sourceRecordId: parsed.sourceRecordId,
      logicalKey: logicalChapterKey(file.seriesDir, parsed.volume, parsed.chapter),
      filename: file.filename,
      filenameExtension: parsed.extensionToken,
      parsedSeriesId: parsed.parsedSeriesId,
      parseConfidence: parsed.confidence,
      parseNotes: parsed.notes,
      bytes: stat.size,
      mtimeMs,
      sha256,
      zipOk,
      pageCount: pages.length,
      imageCount,
      errorCount,
      scanError,
    };
    try {
      upsertArchive(db, record, pages);
    } catch (err) {
      log(`[${i + 1}/${files.length}] database error for ${file.filename}: ${errorMessage(err)}`);
      continue;
    }

    summary.scanned++;
    summary.pages += pages.length;
    summary.imageErrors += errorCount;
    if (!zipOk || imageCount === 0) summary.invalid++;
    const sizeMb = (stat.size / 1048576).toFixed(1);
    log(`[${i + 1}/${files.length}] ${file.extension} · ${file.filename} — ${pages.length} entries, ${sizeMb} MB${zipOk ? "" : " [INVALID]"}`);
  }

  summary.durationMs = Date.now() - started;
  return summary;
}
