import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const SIDEBAR_FILES = [
  "app/web/src/shell/Sidebar.tsx",
  "app/web/src/shell/ActivityDock.tsx",
];

describe("sidebar headings", () => {
  it("never use letter-spaced uppercase", () => {
    for (const rel of SIDEBAR_FILES) {
      const src = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      for (const line of src.split("\n")) {
        if (!/(?:<h[1-6]\b|\bheading\w*\s*=)/.test(line)) continue;
        assert.doesNotMatch(line, /\buppercase\b/, `${rel} heading uses uppercase: ${line.trim()}`);
        assert.doesNotMatch(line, /\btracking-(?:wide|wider|widest)\b/, `${rel} heading uses letter-spacing: ${line.trim()}`);
      }
    }
  });
});
