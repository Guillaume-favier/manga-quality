import path from "node:path";
import type { ParsedFilename } from "./types.ts";

function normalizeNumber(raw: string): string {
  const n = Number(raw);
  return Number.isFinite(n) ? String(n) : raw;
}

/**
 * Parse names like:
 *   [Comix]-V0-C1-[MjIwMjQ4NQ]-[ZG52Zw].cbz
 *   [AsuraScans]-C6-[Ng]-[c3Vydml2...].cbz
 *   [FlameComics]-C6-[MTY3MQ]-[Mg].cbz
 *
 * The folder is authoritative for extension and series ID. Bracketed values are
 * retained separately so inconsistent conventions are visible instead of lost.
 */
export function parseChapterFilename(
  filename: string,
  extensionDir: string,
  seriesDir: string,
): ParsedFilename {
  const base = path.basename(filename).replace(/\.cbz$/i, "");
  const tokens = [...base.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1].trim());
  const notes: string[] = [];

  const extensionToken = tokens[0] || null;
  let volumeToken: string | null = null;
  let chapterToken: string | null = null;
  let volume: string | null = null;
  let chapter: string | null = null;

  // Standard names put V/C outside brackets:
  //   [Comix]-V0-C1-[source]-[series]
  // Some variants bracket them instead, so check any middle bracket tokens
  // first, then the text with bracketed identifiers removed.
  for (const token of tokens.slice(1, Math.max(1, tokens.length - 2))) {
    if (volumeToken === null) {
      const v = token.match(/^V(\d+(?:\.\d+)?)$/i);
      if (v) {
        volumeToken = token;
        volume = normalizeNumber(v[1]);
        continue;
      }
    }
    if (chapterToken === null) {
      const c = token.match(/^C(\d+(?:\.\d+)?)$/i);
      if (c) {
        chapterToken = token;
        chapter = normalizeNumber(c[1]);
      }
    }
  }
  const plain = base.replace(/\[[^\]]*\]/g, " ");
  if (chapter === null) {
    const c = plain.match(/(?:^|[^A-Za-z0-9])C(\d+(?:\.\d+)?)(?=$|[^0-9.])/i);
    if (c) {
      chapterToken = c[0].replace(/^[^A-Za-z0-9]+/, "").trim();
      chapter = normalizeNumber(c[1]);
    }
  }
  if (volume === null) {
    const v = plain.match(/(?:^|[^A-Za-z0-9])V(\d+(?:\.\d+)?)(?=$|[^0-9.])/i);
    if (v) {
      volumeToken = v[0].replace(/^[^A-Za-z0-9]+/, "").trim();
      volume = normalizeNumber(v[1]);
    }
  }

  const parsedSeriesId = tokens.length >= 2 ? tokens[tokens.length - 1] : null;
  const sourceRecordId = tokens.length >= 3 ? tokens[tokens.length - 2] : null;

  if (tokens.length < 3) notes.push("fewer than three bracketed fields");
  if (extensionToken && extensionToken.toLowerCase() !== extensionDir.toLowerCase()) {
    notes.push(`filename extension '${extensionToken}' differs from folder '${extensionDir}'`);
  }
  if (parsedSeriesId && parsedSeriesId !== seriesDir) {
    notes.push(`filename series '${parsedSeriesId}' differs from folder '${seriesDir}'`);
  }
  if (chapter === null) notes.push("chapter number missing");
  if (sourceRecordId === null) notes.push("source record id missing");

  let confidence = 1;
  if (tokens.length < 3) confidence -= 0.3;
  if (chapter === null) confidence -= 0.45;
  if (volume === null && tokens.length > 0) confidence -= 0.05;
  if (extensionToken && extensionToken.toLowerCase() !== extensionDir.toLowerCase()) confidence -= 0.15;
  if (parsedSeriesId && parsedSeriesId !== seriesDir) confidence -= 0.2;
  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(2))));

  return {
    extensionToken,
    volumeToken,
    volume,
    chapterToken,
    chapter,
    sourceRecordId,
    parsedSeriesId,
    tokens,
    confidence,
    notes,
  };
}

export function logicalChapterKey(seriesId: string, volume: string | null, chapter: string | null): string {
  // Missing volume is conventionally volume 0 in this library.
  const v = normalizeNumber(volume ?? "0");
  const c = chapter === null ? "unknown" : normalizeNumber(chapter);
  return `${seriesId}|${v}|${c}`;
}

/** Natural sort for names such as `2-hash` before `10-hash`. */
export function naturalCompare(a: string, b: string): number {
  const re = /(\d+)|(\D+)/g;
  const aa = a.match(re) ?? [a];
  const bb = b.match(re) ?? [b];
  const n = Math.max(aa.length, bb.length);
  for (let i = 0; i < n; i++) {
    if (aa[i] === undefined) return -1;
    if (bb[i] === undefined) return 1;
    const x = aa[i];
    const y = bb[i];
    const xd = /^\d+$/.test(x);
    const yd = /^\d+$/.test(y);
    if (xd && yd) {
      const xi = BigInt(x);
      const yi = BigInt(y);
      if (xi !== yi) return xi < yi ? -1 : 1;
      if (x.length !== y.length) return x.length < y.length ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}
