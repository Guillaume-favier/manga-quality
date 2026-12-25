import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import sharp from "sharp";
import { naturalCompare } from "./parse.ts";
import type { PageInput } from "./types.ts";

const NON_PAGE_EXTENSIONS = new Set([
  ".xml", ".txt", ".json", ".nfo", ".md", ".yaml", ".yml", ".toml", ".ini", ".db", ".sqlite",
]);

export interface CbzListing {
  ok: boolean;
  error: string | null;
  names: string[];
  sizes: Map<string, number>;
}

function openZip(zipPath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false, decodeStrings: true }, (err, zip) => {
      if (err || !zip) reject(err ?? new Error("could not open zip"));
      else resolve(zip);
    });
  });
}

function isPageCandidate(name: string): boolean {
  if (name.endsWith("/")) return false;
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("__MACOSX/") || normalized.includes("/__MACOSX/")) return false;
  const base = path.posix.basename(normalized);
  if (!base || base.startsWith(".")) return false;
  const ext = path.posix.extname(base).toLowerCase();
  if (NON_PAGE_EXTENSIONS.has(ext)) return false;
  return true;
}

/** Sorted, user-visible page candidates inside a CBZ. */
export async function listCbz(zipPath: string): Promise<CbzListing> {
  let zip: ZipFile;
  try {
    zip = await openZip(zipPath);
  } catch (err) {
    return { ok: false, error: errorMessage(err), names: [], sizes: new Map() };
  }
  const pages: { name: string; size: number }[] = [];
  let error: string | null = null;
  try {
    await new Promise<void>((resolve) => {
      zip.on("entry", (entry: Entry) => {
        if (isPageCandidate(entry.fileName)) {
          pages.push({ name: entry.fileName, size: entry.uncompressedSize });
        }
        zip.readEntry();
      });
      zip.once("end", resolve);
      zip.once("error", (err) => {
        error = errorMessage(err);
        resolve();
      });
      zip.readEntry();
    });
  } finally {
    try { zip.close(); } catch { /* already closed */ }
  }
  // Sorting by the whole central-directory name is deliberate: page names carry
  // a numeric prefix and several providers store 10 before 2.
  pages.sort((a, b) => naturalCompare(a.name, b.name));
  const names = pages.map((p) => p.name);
  const unique = new Set(names);
  if (!error && unique.size !== names.length) error = "duplicate page names in archive";
  return { ok: error === null, error, names, sizes: new Map(pages.map((p) => [p.name, p.size])) };
}

function readEntryBuffer(zip: ZipFile, entry: Entry): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error("could not open zip entry"));
        return;
      }
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.once("error", reject);
      stream.once("end", () => resolve(Buffer.concat(chunks)));
    });
  });
}

export interface ReadEntriesResult {
  ok: boolean;
  error: string | null;
  errors: Map<string, string>;
}

/**
 * Read only selected page names (all pages when selected is omitted). This
 * keeps large archives streaming instead of loading every image at once.
 */
export async function readCbzEntries(
  zipPath: string,
  onEntry: (name: string, buffer: Buffer) => Promise<void> | void,
  selected?: Set<string>,
): Promise<ReadEntriesResult> {
  let zip: ZipFile;
  try {
    zip = await openZip(zipPath);
  } catch (err) {
    return { ok: false, error: errorMessage(err), errors: new Map() };
  }
  const errors = new Map<string, string>();
  let zipError: string | null = null;
  try {
    await new Promise<void>((resolve) => {
      let chain = Promise.resolve();
      zip.on("entry", (entry: Entry) => {
        if (entry.fileName.endsWith("/") || !isPageCandidate(entry.fileName)) {
          zip.readEntry();
          return;
        }
        if (selected && !selected.has(entry.fileName)) {
          zip.readEntry();
          return;
        }
        chain = chain.then(async () => {
          try {
            const buffer = await readEntryBuffer(zip, entry);
            await onEntry(entry.fileName, buffer);
          } catch (err) {
            errors.set(entry.fileName, errorMessage(err));
          }
          zip.readEntry();
        });
      });
      zip.once("end", () => {
        chain.then(resolve, (err) => {
          zipError = errorMessage(err);
          resolve();
        });
      });
      zip.once("error", (err) => {
        zipError = errorMessage(err);
        resolve();
      });
      zip.readEntry();
    });
  } finally {
    try { zip.close(); } catch { /* already closed */ }
  }
  return { ok: zipError === null, error: zipError, errors };
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest("hex");
}

export function sha256Buffer(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

/** Detect the actual codec, including lossless WebP (VP8L vs VP8). */
export function sniffCodec(buffer: Buffer): { codec: string | null; lossless: boolean | null } {
  if (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    let offset = 12;
    let foundLossy = false;
    let foundLossless = false;
    while (offset + 8 <= buffer.length) {
      const fourcc = buffer.toString("ascii", offset, offset + 4);
      const size = buffer.readUInt32LE(offset + 4);
      if (fourcc === "VP8 ") foundLossy = true;
      if (fourcc === "VP8L") foundLossless = true;
      offset += 8 + size + (size & 1);
    }
    if (foundLossless && !foundLossy) return { codec: "webp-lossless", lossless: true };
    if (foundLossy) return { codec: "webp-lossy", lossless: false };
    return { codec: "webp", lossless: foundLossless ? true : null };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { codec: "jpeg", lossless: false };
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { codec: "png", lossless: true };
  }
  if (buffer.length >= 6 && ["GIF87a", "GIF89a"].includes(buffer.toString("ascii", 0, 6))) {
    return { codec: "gif", lossless: false };
  }
  return { codec: null, lossless: null };
}

export interface DecodedMetadata {
  isImage: boolean;
  width: number | null;
  height: number | null;
  format: string | null;
  codec: string | null;
  lossless: boolean | null;
  hasAlpha: boolean | null;
  chromaSubsampling: string | null;
  error: string | null;
}

export async function inspectImageBuffer(buffer: Buffer): Promise<DecodedMetadata> {
  try {
    const meta = await sharp(buffer, { limitInputPixels: 1_000_000_000, animated: false }).metadata();
    if (!meta.format || !meta.width || !meta.height) {
      return {
        isImage: false, width: null, height: null, format: meta.format ?? null, codec: null,
        lossless: null, hasAlpha: null, chromaSubsampling: null, error: "missing image dimensions",
      };
    }
    const swapped = typeof meta.orientation === "number" && meta.orientation >= 5;
    const sniffed = sniffCodec(buffer);
    const codec = sniffed.codec ?? meta.format;
    const lossless = sniffed.lossless ?? (codec === "png" ? true : null);
    return {
      isImage: true,
      width: swapped ? meta.height : meta.width,
      height: swapped ? meta.width : meta.height,
      format: meta.format,
      codec,
      lossless,
      hasAlpha: typeof meta.hasAlpha === "boolean" ? meta.hasAlpha : null,
      chromaSubsampling: meta.chromaSubsampling ?? null,
      error: null,
    };
  } catch (err) {
    return {
      isImage: false, width: null, height: null, format: null, codec: null,
      lossless: null, hasAlpha: null, chromaSubsampling: null, error: errorMessage(err),
    };
  }
}

export async function inspectPageBuffer(index: number, name: string, buffer: Buffer): Promise<PageInput> {
  const meta = await inspectImageBuffer(buffer);
  return { index, name, bytes: buffer.length, sha256: sha256Buffer(buffer), ...meta };
}

export interface DiscoveredCbz {
  path: string;
  extension: string;
  seriesDir: string;
  filename: string;
}

export async function discoverCbzFiles(root: string): Promise<DiscoveredCbz[]> {
  const found: DiscoveredCbz[] = [];
  async function walk(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => naturalCompare(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".cbz")) {
        const rel = path.relative(root, full).split(path.sep);
        found.push({
          path: full,
          extension: rel.length >= 3 ? rel[0] : "unknown",
          seriesDir: rel.length >= 3 ? rel[1] : rel.length === 2 ? rel[0] : "unknown",
          filename: entry.name,
        });
      }
    }
  }
  await walk(root);
  return found;
}
