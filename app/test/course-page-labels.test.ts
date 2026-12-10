import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const FILES = [
  "app/web/src/pages/CoursePage.tsx",
  "app/web/src/components/NextAction.tsx",
  "app/web/src/components/NextStep.tsx",
  "app/web/src/pages/AnkiGuidePage.tsx",
];

describe("course page labels", () => {
  it("never use letter-spaced uppercase", () => {
    for (const rel of FILES) {
      const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      assert.doesNotMatch(src, /\buppercase\b/, `${rel} uses uppercase`);
      assert.doesNotMatch(src, /\btracking-(?:wide|wider|widest)\b/, `${rel} uses letter-spacing`);
    }
  });

  it("remove obsolete course page copy", () => {
    const src = fs.readFileSync(path.join(repoRoot, "app/web/src/pages/CoursePage.tsx"), "utf8");
    assert.ok(!src.includes("Come stai andando"), "CoursePage.tsx still contains 'Come stai andando'");
    assert.ok(!src.includes("Consigliato ora"), "CoursePage.tsx still contains 'Consigliato ora'");
  });
});
