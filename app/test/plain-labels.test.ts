import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const CONNECT_REL = "app/web/src/shell/settings/Connect.tsx";
const STATIC_FILES = [
  "app/web/src/exercise/ExercisePage.tsx",
  "app/web/src/map/ChainTable.tsx",
  "app/web/src/shell/ActivityDock.tsx",
  "app/web/src/shell/QuotaMeter.tsx",
];

function tsxFiles(dirRel: string, required: string[]): string[] {
  const entries = fs
    .readdirSync(path.join(repoRoot, dirRel))
    .filter((name) => name.endsWith(".tsx"))
    .sort();
  assert.ok(entries.length > 0, `${dirRel} has no .tsx files`);
  for (const name of required) {
    assert.ok(entries.includes(name), `${dirRel} is missing ${name}`);
  }
  return entries.map((name) => `${dirRel}/${name}`);
}

describe("plain labels", () => {
  it("no uppercase or tracking classes in lesson, exercise, chains, shell and settings labels", () => {
    const files = [
      ...tsxFiles("app/web/src/lesson", ["ReferenceView.tsx", "NodeView.tsx"]),
      ...tsxFiles("app/web/src/shell/settings", ["ui.tsx", "Connect.tsx"]),
      ...STATIC_FILES,
    ];
    for (const rel of files) {
      const lines = fs.readFileSync(path.join(repoRoot, rel), "utf8").split(/\r?\n/);
      for (const [idx, line] of lines.entries()) {
        if (rel === CONNECT_REL && line.includes("{userCode}")) continue;
        const n = idx + 1;
        assert.doesNotMatch(line, /\buppercase\b/, `${rel}:${n} ${line.trim()}`);
        assert.doesNotMatch(line, /\btracking-[\w[\]./-]+/, `${rel}:${n} ${line.trim()}`);
      }
    }
  });

  it("keeps the pairing code letter-spaced", () => {
    const src = fs.readFileSync(path.join(repoRoot, CONNECT_REL), "utf8");
    const line = src.split(/\r?\n/).find((l) => l.includes("{userCode}"));
    assert.ok(line, `${CONNECT_REL} is missing the {userCode} line`);
    assert.match(line, /\btracking-widest\b/);
  });

  it("node number rule has no uppercase or letter-spacing", () => {
    const css = fs.readFileSync(path.join(repoRoot, "app/web/src/styles.css"), "utf8");
    const match = css.match(/\.node-rich \.node-card-num\s*\{([^}]*)\}/);
    assert.ok(match, "app/web/src/styles.css is missing .node-rich .node-card-num");
    const body = match[1];
    assert.doesNotMatch(body, /text-transform/);
    assert.doesNotMatch(body, /letter-spacing/);
  });

  it("exercise final badge uses sentence case", () => {
    const src = fs.readFileSync(path.join(repoRoot, "app/web/src/exercise/ExercisePage.tsx"), "utf8");
    assert.match(src, />Esercizio finale</);
  });
});
