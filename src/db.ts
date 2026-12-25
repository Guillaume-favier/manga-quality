import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PageInput, VersionQuality } from "./types.ts";

export interface ScanArchiveRecord {
  path: string;
  extension: string;
  seriesId: string;
  seriesDir: string;
  volume: string | null;
  chapter: string | null;
  sourceRecordId: string | null;
  logicalKey: string;
  filename: string;
  filenameExtension: string | null;
  parsedSeriesId: string | null;
  parseConfidence: number;
  parseNotes: string[];
  bytes: number;
  mtimeMs: number;
  sha256: string | null;
  zipOk: boolean;
  pageCount: number;
  imageCount: number;
  errorCount: number;
  scanError: string | null;
}

export function openDb(dbPath: string): DatabaseSync {
  const dir = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archives (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      extension TEXT NOT NULL,
      series_id TEXT NOT NULL,
      series_dir TEXT NOT NULL,
      volume TEXT,
      chapter TEXT,
      source_record_id TEXT,
      logical_key TEXT NOT NULL,
      filename TEXT NOT NULL,
      filename_extension TEXT,
      parsed_series_id TEXT,
      parse_confidence REAL NOT NULL DEFAULT 0,
      parse_notes TEXT NOT NULL DEFAULT '[]',
      bytes INTEGER NOT NULL DEFAULT 0,
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      zip_ok INTEGER NOT NULL DEFAULT 0,
      page_count INTEGER NOT NULL DEFAULT 0,
      image_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      scan_error TEXT,
      scanned_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pages (
      archive_id INTEGER NOT NULL REFERENCES archives(id) ON DELETE CASCADE,
      page_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      is_image INTEGER NOT NULL,
      format TEXT,
      codec TEXT,
      lossless INTEGER,
      width INTEGER,
      height INTEGER,
      has_alpha INTEGER,
      chroma_subsampling TEXT,
      sha256 TEXT,
      error TEXT,
      PRIMARY KEY (archive_id, page_index)
    );

    CREATE TABLE IF NOT EXISTS version_quality (
      archive_id INTEGER PRIMARY KEY REFERENCES archives(id) ON DELETE CASCADE,
      metric_version TEXT NOT NULL,
      status TEXT NOT NULL,
      category TEXT NOT NULL,
      issues TEXT NOT NULL,
      sampled_count INTEGER NOT NULL,
      content_count INTEGER NOT NULL,
      width_median REAL,
      width_floor REAL,
      width_max REAL,
      effective_width_median REAL,
      effective_width_floor REAL,
      upscale_ratio REAL,
      detail_score_median REAL,
      acutance_median REAL,
      legibility_median REAL,
      legibility_floor REAL,
      blockiness_median REAL,
      blockiness_worst REAL,
      hf_noise_median REAL,
      chroma_definition_median REAL,
      banding_worst REAL,
      color_ratio REAL,
      codecs TEXT NOT NULL,
      best_json TEXT,
      sampled_pages TEXT NOT NULL,
      skipped TEXT NOT NULL,
      error TEXT,
      scored_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      command TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      details TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_archives_logical ON archives(logical_key);
    CREATE INDEX IF NOT EXISTS idx_archives_extension ON archives(extension);
    CREATE INDEX IF NOT EXISTS idx_archives_sha ON archives(sha256);
  `);
}

interface ExistingArchive { id: number }

export function upsertArchive(db: DatabaseSync, record: ScanArchiveRecord, pages: PageInput[]): number {
  const existing = db.prepare("SELECT id FROM archives WHERE path = ?").get(record.path) as ExistingArchive | undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    let id: number;
    const scannedAt = new Date().toISOString();
    if (existing) {
      id = existing.id;
      db.prepare(`
        UPDATE archives SET extension=?, series_id=?, series_dir=?, volume=?, chapter=?, source_record_id=?,
          logical_key=?, filename=?, filename_extension=?, parsed_series_id=?, parse_confidence=?, parse_notes=?,
          bytes=?, mtime_ms=?, sha256=?, zip_ok=?, page_count=?, image_count=?, error_count=?, scan_error=?, scanned_at=?
        WHERE id=?
      `).run(
        record.extension, record.seriesId, record.seriesDir, record.volume, record.chapter, record.sourceRecordId,
        record.logicalKey, record.filename, record.filenameExtension, record.parsedSeriesId, record.parseConfidence,
        JSON.stringify(record.parseNotes), record.bytes, record.mtimeMs, record.sha256, record.zipOk ? 1 : 0,
        record.pageCount, record.imageCount, record.errorCount, record.scanError, scannedAt, id,
      );
      db.prepare("DELETE FROM pages WHERE archive_id = ?").run(id);
      db.prepare("DELETE FROM version_quality WHERE archive_id = ?").run(id);
    } else {
      const res = db.prepare(`
        INSERT INTO archives (path, extension, series_id, series_dir, volume, chapter, source_record_id,
          logical_key, filename, filename_extension, parsed_series_id, parse_confidence, parse_notes,
          bytes, mtime_ms, sha256, zip_ok, page_count, image_count, error_count, scan_error, scanned_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        record.path, record.extension, record.seriesId, record.seriesDir, record.volume, record.chapter,
        record.sourceRecordId, record.logicalKey, record.filename, record.filenameExtension, record.parsedSeriesId,
        record.parseConfidence, JSON.stringify(record.parseNotes), record.bytes, record.mtimeMs, record.sha256,
        record.zipOk ? 1 : 0, record.pageCount, record.imageCount, record.errorCount, record.scanError, scannedAt,
      );
      id = Number(res.lastInsertRowid);
    }

    const insertPage = db.prepare(`
      INSERT INTO pages (archive_id, page_index, name, bytes, is_image, format, codec, lossless, width, height,
        has_alpha, chroma_subsampling, sha256, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const p of pages) {
      insertPage.run(
        id, p.index, p.name, p.bytes, p.isImage ? 1 : 0, p.format, p.codec,
        p.lossless === null ? null : p.lossless ? 1 : 0, p.width, p.height,
        p.hasAlpha === null ? null : p.hasAlpha ? 1 : 0, p.chromaSubsampling, p.sha256, p.error,
      );
    }
    db.exec("COMMIT");
    return id;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export interface ArchiveRow {
  id: number;
  path: string;
  extension: string;
  series_id: string;
  series_dir: string;
  volume: string | null;
  chapter: string | null;
  source_record_id: string | null;
  logical_key: string;
  filename: string;
  filename_extension: string | null;
  parsed_series_id: string | null;
  parse_confidence: number;
  parse_notes: string;
  bytes: number;
  mtime_ms: number;
  sha256: string | null;
  zip_ok: number;
  page_count: number;
  image_count: number;
  error_count: number;
  scan_error: string | null;
  scanned_at: string;
  metric_version: string | null;
  status: string | null;
  category: string | null;
  issues: string | null;
  sampled_count: number | null;
  content_count: number | null;
  width_median: number | null;
  width_floor: number | null;
  width_max: number | null;
  effective_width_median: number | null;
  effective_width_floor: number | null;
  upscale_ratio: number | null;
  detail_score_median: number | null;
  acutance_median: number | null;
  legibility_median: number | null;
  legibility_floor: number | null;
  blockiness_median: number | null;
  blockiness_worst: number | null;
  hf_noise_median: number | null;
  chroma_definition_median: number | null;
  banding_worst: number | null;
  color_ratio: number | null;
  codecs_quality: string | null;
  best_json: string | null;
  sampled_pages: string | null;
  skipped: string | null;
  quality_error: string | null;
  scored_at: string | null;
}

const ARCHIVE_SELECT = `
  SELECT a.*, q.metric_version, q.status, q.category, q.issues, q.sampled_count, q.content_count,
    q.width_median, q.width_floor, q.width_max, q.effective_width_median, q.effective_width_floor,
    q.upscale_ratio, q.detail_score_median, q.acutance_median, q.legibility_median, q.legibility_floor, q.blockiness_median,
    q.blockiness_worst, q.hf_noise_median, q.chroma_definition_median, q.banding_worst, q.color_ratio,
    q.codecs AS codecs_quality, q.best_json, q.sampled_pages, q.skipped, q.error AS quality_error, q.scored_at
  FROM archives a
  LEFT JOIN version_quality q ON q.archive_id = a.id
`;

export function getArchives(db: DatabaseSync): ArchiveRow[] {
  return db.prepare(`${ARCHIVE_SELECT} ORDER BY a.extension, a.series_id, a.id`).all() as unknown as ArchiveRow[];
}

export function getArchiveById(db: DatabaseSync, id: number): ArchiveRow | undefined {
  return db.prepare(`${ARCHIVE_SELECT} WHERE a.id = ?`).get(id) as unknown as ArchiveRow | undefined;
}

export function getQualityArchiveIds(db: DatabaseSync): Set<number> {
  const rows = db.prepare("SELECT archive_id FROM version_quality").all() as { archive_id: number }[];
  return new Set(rows.map((r) => r.archive_id));
}

export function getArchiveCodecs(db: DatabaseSync, archiveId: number): string[] {
  const rows = db.prepare("SELECT DISTINCT codec FROM pages WHERE archive_id = ? AND codec IS NOT NULL").all(archiveId) as { codec: string }[];
  return rows.map((r) => r.codec);
}

export function saveQuality(db: DatabaseSync, archiveId: number, q: VersionQuality, metricVersion: string): void {
  db.prepare(`
    INSERT INTO version_quality (
      archive_id, metric_version, status, category, issues, sampled_count, content_count,
      width_median, width_floor, width_max, effective_width_median, effective_width_floor, upscale_ratio,
      detail_score_median, acutance_median, legibility_median, legibility_floor, blockiness_median, blockiness_worst,
      hf_noise_median, chroma_definition_median, banding_worst, color_ratio, codecs, best_json,
      sampled_pages, skipped, error, scored_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(archive_id) DO UPDATE SET
      metric_version=excluded.metric_version, status=excluded.status, category=excluded.category,
      issues=excluded.issues, sampled_count=excluded.sampled_count, content_count=excluded.content_count,
      width_median=excluded.width_median, width_floor=excluded.width_floor, width_max=excluded.width_max,
      effective_width_median=excluded.effective_width_median, effective_width_floor=excluded.effective_width_floor,
      upscale_ratio=excluded.upscale_ratio, detail_score_median=excluded.detail_score_median,
      acutance_median=excluded.acutance_median,
      legibility_median=excluded.legibility_median, legibility_floor=excluded.legibility_floor,
      blockiness_median=excluded.blockiness_median, blockiness_worst=excluded.blockiness_worst,
      hf_noise_median=excluded.hf_noise_median, chroma_definition_median=excluded.chroma_definition_median,
      banding_worst=excluded.banding_worst, color_ratio=excluded.color_ratio, codecs=excluded.codecs,
      best_json=excluded.best_json, sampled_pages=excluded.sampled_pages, skipped=excluded.skipped,
      error=excluded.error, scored_at=excluded.scored_at
  `).run(
    archiveId, metricVersion, q.status, q.category, JSON.stringify(q.issues), q.sampledCount, q.contentCount,
    q.widthMedian, q.widthFloor, q.widthMax, q.effectiveWidthMedian, q.effectiveWidthFloor, q.upscaleRatio,
    q.detailScoreMedian, q.acutanceMedian, q.legibilityMedian, q.legibilityFloor, q.blockinessMedian, q.blockinessWorst,
    q.hfNoiseMedian, q.chromaDefinitionMedian, q.bandingWorst, q.colorRatio, JSON.stringify(q.codecs),
    q.best === null ? null : JSON.stringify(q.best), JSON.stringify(q.sampledPages), JSON.stringify(q.skipped),
    q.error, new Date().toISOString(),
  );
}

export function rowToQuality(row: ArchiveRow): VersionQuality {
  return {
    status: (row.status as VersionQuality["status"]) ?? "error",
    category: row.category ?? "broken",
    issues: JSON.parse(row.issues ?? "[]") as string[],
    sampledCount: row.sampled_count ?? 0,
    contentCount: row.content_count ?? 0,
    widthMedian: row.width_median,
    widthFloor: row.width_floor,
    widthMax: row.width_max,
    effectiveWidthMedian: row.effective_width_median,
    effectiveWidthFloor: row.effective_width_floor,
    upscaleRatio: row.upscale_ratio,
    detailScoreMedian: row.detail_score_median,
    acutanceMedian: row.acutance_median,
    legibilityMedian: row.legibility_median,
    legibilityFloor: row.legibility_floor,
    blockinessMedian: row.blockiness_median,
    blockinessWorst: row.blockiness_worst,
    hfNoiseMedian: row.hf_noise_median,
    chromaDefinitionMedian: row.chroma_definition_median,
    bandingWorst: row.banding_worst,
    colorRatio: row.color_ratio,
    codecs: JSON.parse(row.codecs_quality ?? "[]") as string[],
    best: row.best_json ? JSON.parse(row.best_json) : null,
    error: row.quality_error,
    sampledPages: JSON.parse(row.sampled_pages ?? "[]") as number[],
    skipped: JSON.parse(row.skipped ?? "[]"),
  };
}

export function logRun(db: DatabaseSync, command: string, startedAt: string, details: unknown): void {
  db.prepare("INSERT INTO runs (command, started_at, finished_at, details) VALUES (?, ?, ?, ?)").run(
    command, startedAt, new Date().toISOString(), JSON.stringify(details),
  );
}
