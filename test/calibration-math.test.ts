import test from "node:test";
import assert from "node:assert/strict";
import { spearman } from "../src/calibration.ts";

test("Spearman is +1 for perfectly increasing ranks and -1 for decreasing", () => {
  assert.ok(Math.abs(spearman([1, 2, 3, 4, 5], [10, 20, 30, 40, 50]) - 1) < 1e-9);
  assert.ok(Math.abs(spearman([1, 2, 3, 4, 5], [50, 40, 30, 20, 10]) + 1) < 1e-9);
});

test("Spearman handles ties without NaN", () => {
  const r = spearman([1, 2, 2, 3, 3, 4], [10, 20, 20, 30, 30, 40]);
  assert.ok(Number.isFinite(r));
  assert.ok(r > 0.95);
});
