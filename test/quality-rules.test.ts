import test from "node:test";
import assert from "node:assert/strict";
import { classifyVersion, compareImages, compareVersions } from "../src/quality-rules.ts";
import { fakeImage, fakeQuality } from "./helpers.ts";

function classify(overrides: Parameters<typeof fakeQuality>[0]) {
  const q = fakeQuality(overrides);
  const { category, issues } = classifyVersion(q);
  return { category, issues };
}

test("clean tiers follow effective width, not raw width", () => {
  assert.equal(classify({ effectiveWidthMedian: 1200, widthMedian: 1400, upscaleRatio: 1400 / 1200, blockinessWorst: 0.05 }).category, "clean_highres");
  assert.equal(classify({ effectiveWidthMedian: 850, widthMedian: 850, upscaleRatio: 1, blockinessWorst: 0.05 }).category, "clean_standard");
  assert.equal(classify({ effectiveWidthMedian: 700, widthMedian: 700, upscaleRatio: 1, blockinessWorst: 0.05 }).category, "clean_downscaled");
});

test("soft and upscaled thresholds depend on width/effective ratio", () => {
  assert.equal(classify({ widthMedian: 760, effectiveWidthMedian: 760, upscaleRatio: 1, blockinessWorst: 0.05 }).category, "clean_downscaled");
  assert.equal(classify({ widthMedian: 1000, effectiveWidthMedian: 820, upscaleRatio: 1000 / 820, blockinessWorst: 0.05 }).category, "soft");
  assert.equal(classify({ widthMedian: 1400, effectiveWidthMedian: 950, upscaleRatio: 1400 / 950, blockinessWorst: 0.05 }).category, "upscaled");
});

test("blocking needs both a bad median and a bad upper quartile", () => {
  assert.equal(classify({ blockinessMedian: 0.33, blockinessWorst: 0.35 }).category, "blocky");
  assert.equal(classify({ blockinessMedian: 0.2, blockinessWorst: 0.5 }).category, "clean_standard");
  assert.equal(classify({ blockinessMedian: 0.31, blockinessWorst: 0.31 }).category, "clean_standard");
});

test("low resolution outranks soft/upscaled, and broken wins", () => {
  assert.equal(classify({ widthMedian: 700, effectiveWidthMedian: 500, upscaleRatio: 1.4, blockinessWorst: 0.5, blockinessMedian: 0.4 }).category, "low_resolution");
  assert.equal(classify({ skipped: [{ pageIndex: 3, pageName: "3-x", reason: "decode_error" }] }).category, "broken");
  assert.equal(classify({ status: "error" }).category, "broken");
  assert.equal(classify({ status: "no_content" }).category, "broken");
});

test("version comparison refuses broken files and prefers clean standard over soft high width", () => {
  const broken = fakeQuality({ category: "broken", widthMedian: 2000, effectiveWidthMedian: 2000 });
  const clean = fakeQuality({ category: "clean_standard", widthMedian: 800, effectiveWidthMedian: 800 });
  assert.ok(compareVersions(clean, broken) < 0);

  const softWide = fakeQuality({ category: "soft", widthMedian: 1600, effectiveWidthMedian: 900 });
  assert.ok(compareVersions(clean, softWide) < 0);

  const sameTierNarrow = fakeQuality({ category: "clean_standard", effectiveWidthMedian: 820 });
  const sameTierWide = fakeQuality({ category: "clean_standard", effectiveWidthMedian: 900 });
  assert.ok(compareVersions(sameTierWide, sameTierNarrow) < 0);
});

test("image exemplar comparison avoids blocky pages", () => {
  const blocky = fakeImage({ pageIndex: 2, effectiveWidth: 900, blockiness: 0.4 });
  const clean = fakeImage({ pageIndex: 3, effectiveWidth: 880, blockiness: 0.05 });
  assert.ok(compareImages(clean, blocky) < 0);
});
