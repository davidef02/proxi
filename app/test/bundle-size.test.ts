import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");
const distDir = path.join(repoRoot, "app/web/dist");
const indexPath = path.join(distDir, "index.html");
const MAX_ENTRY_BYTES = 500 * 1024;

describe("bundle size", () => {
  it("entry chunk is <= 500 kB uncompressed and lazy routes are split into separate chunks", () => {
    assert.ok(fs.existsSync(indexPath), "missing app/web/dist/index.html — run npm run app:build first");
    const html = fs.readFileSync(indexPath, "utf8");

    const srcs = [...html.matchAll(/<script type="module"[^>]*src="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(srcs.length, 1, `expected 1 module script in index.html, found ${srcs.length}: ${srcs.join(", ")}`);

    const entryPath = path.join(distDir, srcs[0].replace(/^\/+/, ""));
    assert.ok(fs.existsSync(entryPath), `entry script missing: ${entryPath}`);

    const size = fs.statSync(entryPath).size;
    assert.ok(size <= MAX_ENTRY_BYTES, `entry chunk ${srcs[0]} is ${size} bytes (budget <= ${MAX_ENTRY_BYTES})`);

    const assetsDir = path.join(distDir, "assets");
    const jsAssets = fs.readdirSync(assetsDir).filter((f) => f.endsWith(".js"));
    assert.ok(jsAssets.length >= 2, `expected at least 2 .js chunks in ${assetsDir}, found ${jsAssets.length}`);
  });
});
