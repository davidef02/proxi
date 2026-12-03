import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Assembled at runtime so this file's source never self-matches git grep.
const d3Shape = ["d3", "shape"].join("-");
const REMOVED_DEPS = [
  ["@xyflow", "react"].join("/"),
  ["@dagrejs", "dagre"].join("/"),
  d3Shape,
  ["@types", d3Shape].join("/"),
];
const GREP_PATTERN = ["@xyflow", "/react|@dagrejs", "/dagre|d3", "-shape"].join("");

type DepsBlock = Record<string, string> | undefined;

function findDeclared(section: DepsBlock): string[] {
  if (!section) return [];
  return REMOVED_DEPS.filter((dep) => Object.hasOwn(section, dep));
}

function readJson<T>(relPath: string): T {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relPath), "utf8")) as T;
}

describe("unused graph dependencies", () => {
  it("are absent from package.json dependencies and devDependencies", () => {
    const pkg = readJson<{ dependencies?: DepsBlock; devDependencies?: DepsBlock }>("package.json");
    const found = [
      ...findDeclared(pkg.dependencies).map((d) => `dependencies.${d}`),
      ...findDeclared(pkg.devDependencies).map((d) => `devDependencies.${d}`),
    ];
    assert.deepEqual(found, [], `removed deps still in package.json: ${found.join(", ")}`);
  });

  it("are absent from package-lock.json root declarations", () => {
    const lock = readJson<{
      packages?: Record<string, { dependencies?: DepsBlock; devDependencies?: DepsBlock }>;
    }>("package-lock.json");
    const root = lock.packages?.[""];
    assert.ok(root, 'package-lock.json is missing packages[""]');
    const found = [
      ...findDeclared(root.dependencies).map((d) => `packages[""].dependencies.${d}`),
      ...findDeclared(root.devDependencies).map((d) => `packages[""].devDependencies.${d}`),
    ];
    assert.deepEqual(found, [], `removed deps still in package-lock.json root: ${found.join(", ")}`);
  });

  it("are not imported or referenced in tracked source files", (t) => {
    const r = spawnSync(
      "git",
      [
        "grep",
        "-l",
        "-I",
        "-E",
        GREP_PATTERN,
        "--",
        "app",
        "src-tauri",
        "crates",
        "scripts",
        ":!app/test/deps.test.ts",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );
    if (r.error) return t.skip(`git not available: ${r.error.message}`);
    let files: string[];
    if (r.status === 1) {
      files = [];
    } else if (r.status === 0) {
      files = r.stdout.split(/\r?\n/).filter(Boolean);
    } else {
      assert.fail(r.stderr);
    }
    assert.deepEqual(files, [], `removed deps referenced in:\n${files.join("\n")}`);
  });
});
