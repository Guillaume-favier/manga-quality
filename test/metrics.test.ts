import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { listCbz, readCbzEntries } from "../src/archive.ts";
import { analyzePageBuffer, analyzeTile, decodeOriented } from "../src/metrics.ts";
import { makeArt, makeSolid, makeTempDir, makeZip } from "./helpers.ts";
import fsp from "node:fs/promises";
import path from "node:path";

test("width is measured directly and a 2x upscale does not double effective width", async () => {
  const native = await makeArt(800, 800, { format: "png", seed: 4 });
  const nImg = await decodeOriented(native);
  const mNative = await analyzeTile(nImg, 0, 0, nImg.width, nImg.height);
  assert.equal(mNative.width, 800);
  assert.ok(mNative.effectiveWidth >= 760);
  assert.ok(mNative.effectiveRatio >= 0.95);

  const upscaled = await sharp(native).resize(1600, 1600, { kernel: "lanczos3" }).webp({ quality: 90 }).toBuffer();
  const uImg = await decodeOriented(upscaled);
  const mUp = await analyzeTile(uImg, 0, 0, uImg.width, uImg.height);
  assert.equal(mUp.width, 1600);
  assert.ok(mUp.effectiveRatio < 0.9, `expected <0.9, got ${mUp.effectiveRatio}`);
  assert.ok(mUp.effectiveWidth < mNative.effectiveWidth * 1.8);
});

test("JPEG blocking rises at low quality while clean WebP is not blocky", async () => {
  const source = await makeArt(800, 800, { format: "png", seed: 5 });
  const clean = await decodeOriented(await sharp(source).webp({ quality: 92 }).toBuffer());
  const lowJpeg = await decodeOriented(await sharp(source).jpeg({ quality: 10 }).toBuffer());
  const mClean = await analyzeTile(clean, 0, 0, clean.width, clean.height);
  const mLow = await analyzeTile(lowJpeg, 0, 0, lowJpeg.width, lowJpeg.height);
  assert.ok(mClean.blockiness < 0.1, `clean blockiness ${mClean.blockiness}`);
  assert.ok(mLow.blockiness > mClean.blockiness + 0.04, `low JPEG ${mLow.blockiness} vs clean ${mClean.blockiness}`);
});

test("long strips are sampled as tiles and blank/banner pages are skipped", async () => {
  const stripRaw = await makeArt(800, 800, { format: "png", seed: 8 });
  // Stack a square 5 times into one long strip, encoded as WebP.
  const stack = Buffer.alloc(800 * 4000 * 3);
  const tile = (await sharp(stripRaw).raw().toBuffer());
  for (let i = 0; i < 5; i++) tile.copy(stack, i * 800 * 800 * 3);
  const strip = await sharp(stack, { raw: { width: 800, height: 4000, channels: 3 } }).webp({ quality: 90 }).toBuffer();
  const page = await analyzePageBuffer(strip, 2, "2-strip");
  assert.ok(page.quality);
  assert.equal(page.quality?.tileCount, 5);
  assert.equal(page.quality?.width, 800);
  assert.ok((page.quality?.effectiveWidth ?? 0) >= 760);

  const blank = await analyzePageBuffer(await makeSolid(800, 1100), 3, "3-blank");
  assert.equal(blank.skipped?.reason, "blank");

  const banner = await analyzePageBuffer(await makeArt(800, 200, { format: "png" }), 4, "4-banner");
  assert.equal(banner.skipped?.reason, "banner");
});

test("CBZ page listing is naturally sorted and ignores ComicInfo.xml", async () => {
  const dir = await makeTempDir();
  try {
    const cbz = path.join(dir, "book.cbz");
    const img = await makeSolid(600, 800, [120, 130, 140]);
    const zip = makeZip([
      { name: "10-c", data: img },
      { name: "2-b", data: img },
      { name: "1-a", data: img },
      { name: "ComicInfo.xml", data: "<ComicInfo/>" },
      { name: "__MACOSX/._1-a", data: "junk" },
    ]);
    await fsp.writeFile(cbz, zip);
    const listing = await listCbz(cbz);
    assert.equal(listing.ok, true);
    assert.deepEqual(listing.names, ["1-a", "2-b", "10-c"]);
    const read: string[] = [];
    const res = await readCbzEntries(cbz, (name) => { read.push(name); }, new Set(["10-c", "1-a"]));
    assert.equal(res.ok, true);
    assert.deepEqual(read.sort(), ["1-a", "10-c"]);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
