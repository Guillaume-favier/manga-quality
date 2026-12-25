import test from "node:test";
import assert from "node:assert/strict";
import { logicalChapterKey, naturalCompare, parseChapterFilename } from "../src/parse.ts";

test("parses standard Comix filename", () => {
  const p = parseChapterFilename(
    "[Comix]-V0-C1-[MjIwMjQ4NQ]-[ZG52Zw].cbz",
    "Comix",
    "ZG52Zw",
  );
  assert.equal(p.extensionToken, "Comix");
  assert.equal(p.volume, "0");
  assert.equal(p.chapter, "1");
  assert.equal(p.sourceRecordId, "MjIwMjQ4NQ");
  assert.equal(p.parsedSeriesId, "ZG52Zw");
  assert.equal(p.confidence, 1);
  assert.deepEqual(p.notes, []);
});

test("parses Asura filename without a volume token", () => {
  const p = parseChapterFilename(
    "[AsuraScans]-C6-[Ng]-[c3Vydml2aW5nLWFzLWEtZ2VuaXVzLW9uLWJvcnJvd2VkLXRpbWU].cbz",
    "AsuraScans",
    "c3Vydml2aW5nLWFzLWEtZ2VuaXVzLW9uLWJvcnJvd2VkLXRpbWU",
  );
  assert.equal(p.volume, null);
  assert.equal(p.chapter, "6");
  assert.equal(p.sourceRecordId, "Ng");
  assert.equal(p.parsedSeriesId, "c3Vydml2aW5nLWFzLWEtZ2VuaXVzLW9uLWJvcnJvd2VkLXRpbWU");
  assert.ok(p.confidence >= 0.9);
});

test("missing volume and explicit volume zero share a logical chapter", () => {
  const a = parseChapterFilename("[AsuraScans]-C6-[Ng]-[SERIES].cbz", "AsuraScans", "SERIES");
  const b = parseChapterFilename("[AsuraScans]-V0-C6-[Ng]-[SERIES].cbz", "AsuraScans", "SERIES");
  assert.equal(logicalChapterKey("SERIES", a.volume, a.chapter), logicalChapterKey("SERIES", b.volume, b.chapter));
  assert.equal(logicalChapterKey("SERIES", null, "06"), "SERIES|0|6");
  assert.equal(logicalChapterKey("SERIES", "0", "6.5"), "SERIES|0|6.5");
});

test("flags folder and filename mismatches without refusing to parse", () => {
  const p = parseChapterFilename("[OtherExt]-V0-C3-[SRC]-[OTHER].cbz", "RealExt", "REAL");
  assert.equal(p.chapter, "3");
  assert.ok(p.confidence < 1);
  assert.ok(p.notes.some((n) => n.includes("extension")));
  assert.ok(p.notes.some((n) => n.includes("series")));
});

test("natural sort puts page 2 before page 10", () => {
  const names = ["10-fff", "2-bbb", "1-aaa", "11-ggg", "3-ccc"];
  names.sort(naturalCompare);
  assert.deepEqual(names, ["1-aaa", "2-bbb", "3-ccc", "10-fff", "11-ggg"]);
});
