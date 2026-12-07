import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const sessionDir = path.join(repoRoot, "app/web/src/session");

function collectSessionFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectSessionFiles(full));
    else if (/\.(?:ts|tsx|css)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("session labels", () => {
  it("never use letter-spaced uppercase", () => {
    const files = collectSessionFiles(sessionDir).map((full) => ({
      full,
      rel: path.relative(sessionDir, full).replaceAll("\\", "/"),
    }));
    const rels = files.map((f) => f.rel);
    assert.ok(files.length > 0, "expected session source files");
    assert.ok(rels.includes("Dock.tsx"), "expected Dock.tsx in session files");
    assert.ok(rels.includes("session.css"), "expected session.css in session files");

    for (const { full, rel } of files) {
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const n = i + 1;
        assert.doesNotMatch(line, /\buppercase\b/i, `${rel}:${n} uses uppercase: ${line.trim()}`);
        assert.doesNotMatch(line, /letter-spacing/i, `${rel}:${n} uses letter-spacing: ${line.trim()}`);
        assert.doesNotMatch(line, /\btracking-(?:wide|wider|widest)\b/, `${rel}:${n} uses letter-spacing: ${line.trim()}`);
      }
    }
  });
});
