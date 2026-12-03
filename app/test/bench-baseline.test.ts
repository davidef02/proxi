// Pure logic behind `npm run bench:baseline`: medians, the PowerShell process-tree sample, the baseline file
// shape and the repeatability check. No Electron here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const require = createRequire(import.meta.url);
const bench = () => import(pathToFileURL(path.join(here, "../desktop/bench-lib.mjs")).href);

const SHA = "a".repeat(40);
const BASE_SHA = "b".repeat(40);

/** A document that passes validateBaseline; individual tests break one field at a time. */
const validBaseline = () => ({
  schema: 1,
  app: "tauri+rust",
  date: "2026-11-12T10:00:00.000Z",
  commit: SHA,
  base_commit: BASE_SHA,
  dirty: false,
  machine: { cpu: "Test CPU", cores: 8, ram_gb: 16 },
  os: { platform: "win32", release: "10.0.26100", version: "10.0.26100", arch: "x64" },
  runtime: { tauri: "2.0.0" },
  method: {
    fixture: "demo",
    open_hash: "#/c/demo",
    settle_ms: 10000,
    warmup_runs: 1,
    profile: "warm",
    ram_metric: "Win32 WorkingSetPrivate summed over the Tauri process tree (MB = 2^20 bytes)",
    interactive: "[data-testid=next-action] visible and enabled on #/c/demo",
    cold_start: "launch to interactive, prebuilt UI",
  },
  runs: [
    { ram_idle_mb: 300.1, cold_start_ms: 2100, processes: 5 },
    { ram_idle_mb: 310.4, cold_start_ms: 2050, processes: 5 },
    { ram_idle_mb: 305.2, cold_start_ms: 2300, processes: 5 },
    { ram_idle_mb: 299.9, cold_start_ms: 1990, processes: 5 },
    { ram_idle_mb: 320, cold_start_ms: 2200, processes: 5 },
  ],
  ram_idle_mb: 305.2,
  cold_start_ms: 2100,
});

test("median: odd, even, single, unsorted, empty throws, input untouched", async () => {
  const { median } = await bench();
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([7]), 7);
  assert.equal(median([9, 1, 5, 3, 7]), 5);
  assert.throws(() => median([]), /median of empty list/);
  const input = [5, 1, 4];
  median(input);
  assert.deepEqual(input, [5, 1, 4]);
});

test("toMb: bytes become mebibytes with one decimal", async () => {
  const { toMb } = await bench();
  assert.equal(toMb(1048576 * 123.456), 123.5);
  assert.equal(toMb(0), 0);
  assert.equal(toMb(1048576), 1);
});

test("parseProcessSample: an array of rows sums private bytes", async () => {
  const { parseProcessSample } = await bench();
  const out = parseProcessSample(
    JSON.stringify([
      { pid: 10, name: "proxi-app.exe", wsPrivate: 1048576 },
      { pid: 11, name: "proxi-app.exe", wsPrivate: 2 * 1048576 },
    ]),
  );
  assert.deepEqual(out, { pids: [10, 11], bytes: 3145728, processes: 2 });
});

test("parseProcessSample: a single row is wrapped in an array", async () => {
  const { parseProcessSample } = await bench();
  const out = parseProcessSample(JSON.stringify({ pid: 10, name: "proxi-app.exe", wsPrivate: 100 }));
  assert.deepEqual(out, { pids: [10], bytes: 100, processes: 1 });
});

test("parseProcessSample: an empty sample or garbage throws with the stdout excerpt", async () => {
  const { parseProcessSample } = await bench();
  assert.throws(() => parseProcessSample("[]"), /no processes sampled/);
  assert.throws(() => parseProcessSample("<html>nope</html>"), /no processes sampled.*<html>nope/s);
});

test("parseProcessSample: a row without a valid pid or byte count throws", async () => {
  const { parseProcessSample } = await bench();
  assert.throws(() => parseProcessSample(JSON.stringify([{ pid: 10, name: "proxi-app.exe" }])), /no processes sampled/);
  assert.throws(() => parseProcessSample(JSON.stringify([{ pid: 0, name: "proxi-app.exe", wsPrivate: 1 }])), /no processes sampled/);
  assert.throws(() => parseProcessSample(JSON.stringify([{ pid: 10, name: "proxi-app.exe", wsPrivate: -1 }])), /no processes sampled/);
});

test("processSampleScript: walks the process tree and reads WorkingSetPrivate", async () => {
  const { processSampleScript } = await bench();
  const script = processSampleScript(1234);
  for (const part of ["$root = 1234", "WorkingSetPrivate", "ParentProcessId", "-InputObject"]) {
    assert.ok(script.includes(part), `script lacks ${part}`);
  }
  for (const bad of [0, -1, 1.5, "1; rm"]) {
    assert.throws(() => processSampleScript(bad), JSON.stringify(bad));
  }
});

test("buildBaseline: medians of the runs, key order, and a valid document", async () => {
  const { buildBaseline, validateBaseline } = await bench();
  const runs = validBaseline().runs;
  const baseline = buildBaseline({
    app: "tauri+rust",
    runs,
    date: "2026-11-12T10:00:00.000Z",
    commit: SHA,
    baseCommit: BASE_SHA,
    dirty: false,
    machine: { cpu: "Test CPU", cores: 8, ram_gb: 16 },
    os: { platform: "win32", release: "10.0.26100", version: "10.0.26100", arch: "x64" },
    tauri: "2.0.0",
    warmupRuns: 1,
  });
  assert.equal(baseline.app, "tauri+rust");
  assert.equal(baseline.ram_idle_mb, 305.2);
  assert.equal(baseline.cold_start_ms, 2100);
  assert.deepEqual(Object.keys(baseline), [
    "schema",
    "app",
    "date",
    "commit",
    "base_commit",
    "dirty",
    "machine",
    "os",
    "runtime",
    "method",
    "runs",
    "ram_idle_mb",
    "cold_start_ms",
  ]);
  assert.equal(baseline.method.warmup_runs, 1);
  assert.equal(baseline.method.profile, "warm");
  assert.equal(baseline.method.fixture, "demo");
  assert.deepEqual(validateBaseline(baseline), []);
});

test("buildBaseline: a missing base commit stays null", async () => {
  const { buildBaseline } = await bench();
  const { runs, ...rest } = validBaseline();
  const baseline = buildBaseline({ runs, baseCommit: undefined, ...rest, tauri: "2.0.0", warmupRuns: 1 });
  assert.equal(baseline.base_commit, null);
});

test("buildBaseline: the method records the fixture, route and settle time", async () => {
  const { buildBaseline } = await bench();
  const { runs, ...rest } = validBaseline();
  const baseline = buildBaseline({ runs, ...rest, tauri: "2.0.0", warmupRuns: 1 });
  assert.equal(baseline.method.open_hash, "#/c/demo");
  assert.equal(baseline.method.settle_ms, 10000);
  assert.equal(baseline.method.profile, "warm");
  assert.match(baseline.method.ram_metric, /WorkingSetPrivate/);
  assert.match(baseline.method.interactive, /next-action/);
});

test("buildBaseline: emits runtime.tauri with the Tauri ram_metric string", async () => {
  const { buildBaseline } = await bench();
  const { runs, ...rest } = validBaseline();
  const baseline = buildBaseline({ runs, ...rest, tauri: "2.0.0", warmupRuns: 1 });
  assert.deepEqual(baseline.runtime, { tauri: "2.0.0" });
  assert.equal(
    baseline.method.ram_metric,
    "Win32 WorkingSetPrivate summed over the Tauri process tree (MB = 2^20 bytes)",
  );
});

test("validateBaseline: rejects a wrong run count", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.runs = obj.runs.slice(0, 4);
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a median that does not match the runs", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.ram_idle_mb = 999;
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects another platform", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.os.platform = "linux";
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a short commit", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.commit = "abc";
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a missing CPU name", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  delete (obj.machine as { cpu?: string }).cpu;
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a malformed date", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.date = "12/11/2026";
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: accepts a null base commit", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  (obj as { base_commit: string | null }).base_commit = null;
  assert.deepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a malformed base commit", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.base_commit = "abc";
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a non-boolean dirty flag", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  (obj as { dirty?: unknown }).dirty = "no";
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects missing machine numbers", async () => {
  const { validateBaseline } = await bench();
  for (const key of ["cores", "ram_gb"] as const) {
    const obj = validBaseline();
    delete (obj.machine as { cores?: number; ram_gb?: number })[key];
    assert.notDeepEqual(validateBaseline(obj), [], key);
  }
});

test("validateBaseline: rejects missing os fields", async () => {
  const { validateBaseline } = await bench();
  for (const key of ["release", "version", "arch"] as const) {
    const obj = validBaseline();
    delete (obj.os as { release?: string; version?: string; arch?: string })[key];
    assert.notDeepEqual(validateBaseline(obj), [], key);
  }
});

test("validateBaseline: accepts a legacy runtime: { electron: \"45.0.0\" } document", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  delete (obj.runtime as { tauri?: string; electron?: string }).tauri;
  (obj.runtime as { electron?: string }).electron = "45.0.0";
  assert.deepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects an empty runtime.tauri", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.runtime.tauri = "";
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a wrong settle time", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.method.settle_ms = 5000;
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: accepts warm profile, rejects cold, and accepts absent legacy profile", async () => {
  const { validateBaseline } = await bench();
  const warm = validBaseline();
  warm.method.profile = "warm";
  assert.deepEqual(validateBaseline(warm), []);

  const cold = validBaseline();
  cold.method.profile = "cold";
  const coldErrors = validateBaseline(cold);
  assert.notDeepEqual(coldErrors, []);
  assert.ok(coldErrors.some((e: string) => e.includes("warm")));

  const legacy = validBaseline();
  delete (legacy.method as { profile?: string }).profile;
  assert.deepEqual(validateBaseline(legacy), []);
});

test("validateBaseline: rejects a non-positive run measurement", async () => {
  const { validateBaseline } = await bench();
  const zeroRam = validBaseline();
  zeroRam.runs[2].ram_idle_mb = 0;
  assert.notDeepEqual(validateBaseline(zeroRam), []);
  const negativeCold = validBaseline();
  negativeCold.runs[2].cold_start_ms = -1;
  assert.notDeepEqual(validateBaseline(negativeCold), []);
});

test("validateBaseline: rejects a non-integer process count", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.runs[2].processes = 2.5;
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: rejects a cold_start median that does not match the runs", async () => {
  const { validateBaseline } = await bench();
  const obj = validBaseline();
  obj.cold_start_ms = 2101;
  assert.notDeepEqual(validateBaseline(obj), []);
});

test("validateBaseline: null is not an object", async () => {
  const { validateBaseline } = await bench();
  assert.deepEqual(validateBaseline(null), ["not an object"]);
});

test("validateBaseline: an array is not an object", async () => {
  const { validateBaseline } = await bench();
  assert.deepEqual(validateBaseline([]), ["not an object"]);
});

test("drift: 9.9 % is ok, 10 % on either metric is not", async () => {
  const { drift } = await bench();
  const small = drift({ ram_idle_mb: 100, cold_start_ms: 1000 }, { ram_idle_mb: 109.9, cold_start_ms: 1099 });
  assert.ok(Math.abs(small.ram - 0.099) < 1e-9);
  assert.ok(Math.abs(small.cold - 0.099) < 1e-9);
  assert.equal(small.ok, true);
  assert.equal(drift({ ram_idle_mb: 100, cold_start_ms: 1000 }, { ram_idle_mb: 110, cold_start_ms: 1000 }).ok, false);
  assert.equal(drift({ ram_idle_mb: 100, cold_start_ms: 1000 }, { ram_idle_mb: 100, cold_start_ms: 1100 }).ok, false);
});

test("drift: a smaller next run is measured as an absolute change", async () => {
  const { drift } = await bench();
  const d = drift({ ram_idle_mb: 200, cold_start_ms: 1000 }, { ram_idle_mb: 190, cold_start_ms: 950 });
  assert.ok(Math.abs(d.ram - 0.05) < 1e-9);
  assert.ok(Math.abs(d.cold - 0.05) < 1e-9);
  assert.equal(d.ok, true);
});

test("drift: the limit is configurable for a required re-measurement", async () => {
  const { drift } = await bench();
  const over = drift({ ram_idle_mb: 100, cold_start_ms: 1000 }, { ram_idle_mb: 130, cold_start_ms: 1300 });
  assert.equal(over.ok, false);
  assert.equal(drift({ ram_idle_mb: 100, cold_start_ms: 1000 }, { ram_idle_mb: 130, cold_start_ms: 1300 }, 0.5).ok, true);
  assert.equal(drift({ ram_idle_mb: 100, cold_start_ms: 1000 }, { ram_idle_mb: 110, cold_start_ms: 1000 }, 0.05).ok, false);
});

test("targetThresholds: computes 144.6 and 740 targets from M05 baseline", async () => {
  const { targetThresholds } = await bench();
  assert.deepEqual(targetThresholds({ ram_idle_mb: 170.1, cold_start_ms: 740 }), {
    ram_idle_mb: 144.6,
    cold_start_ms: 740,
  });
});

test("drift: with targets performs one-sided upper bound assert", async () => {
  const { drift } = await bench();
  const targets = { ram_idle_mb: 144.6, cold_start_ms: 740 };
  const prev = { ram_idle_mb: 170.1, cold_start_ms: 740 };

  // -15% improvement
  const improved = drift(prev, { ram_idle_mb: 144.6, cold_start_ms: 700 }, 0.1, targets);
  assert.equal(improved.ok, true);

  // regression above the ram target
  const regressedRam = drift(prev, { ram_idle_mb: 145.0, cold_start_ms: 740 }, 0.1, targets);
  assert.equal(regressedRam.ok, false);

  // regression above the cold target
  const regressedCold = drift(prev, { ram_idle_mb: 144.6, cold_start_ms: 741 }, 0.1, targets);
  assert.equal(regressedCold.ok, false);

  // boundary
  const boundary = drift(prev, { ram_idle_mb: 144.6, cold_start_ms: 740 }, 0.1, targets);
  assert.equal(boundary.ok, true);
});

test("validateCompareFile: accepts a baseline with any run count", async () => {
  const { buildBaseline, validateCompareFile } = await bench();
  assert.deepEqual(validateCompareFile(validBaseline()), []);
  const one = buildBaseline({
    app: "tauri+rust",
    runs: [validBaseline().runs[0]],
    date: "2026-11-12T10:00:00.000Z",
    commit: SHA,
    baseCommit: BASE_SHA,
    dirty: false,
    machine: { cpu: "Test CPU", cores: 8, ram_gb: 16 },
    os: { platform: "win32", release: "10.0.26100", version: "10.0.26100", arch: "x64" },
    tauri: "2.0.0",
    warmupRuns: 1,
  });
  assert.deepEqual(validateCompareFile(one), []);
});

test("validateCompareFile: rejects anything that is not a baseline", async () => {
  const { validateCompareFile } = await bench();
  assert.deepEqual(validateCompareFile(null), ["not an object"]);
  assert.notDeepEqual(validateCompareFile({}), []);
  assert.notDeepEqual(validateCompareFile({ runs: [] }), []);
  const zero = validBaseline();
  zero.ram_idle_mb = 0;
  assert.notDeepEqual(validateCompareFile(zero), []);
});

test(
  "bench:baseline rejects a malformed --compare file before launching",
  { skip: process.platform !== "win32" ? "bench:baseline runs on Windows only" : false },
  () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bench-compare-"));
    try {
      const bad = path.join(tmp, "bad.json");
      const out = path.join(tmp, "never.json");
      fs.writeFileSync(bad, JSON.stringify({ runs: [] }));
      const r = spawnSync(process.execPath, [path.join(here, "../desktop/bench-baseline.mjs"), "--compare", bad, "--out", out], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 60000,
      });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /is not a baseline file/);
      assert.equal(fs.existsSync(out), false, "a rejected compare file must not start a run");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  },
);

test("parseArgs: defaults, all four flags, every error case", async () => {
  const { parseArgs } = await bench();
  assert.deepEqual(parseArgs([]), { runs: 5, out: "docs/benchmark-baseline.json", compare: undefined, driftLimit: 0.1, drift: false });
  assert.deepEqual(parseArgs(["--runs", "2", "--out", "x.json", "--compare", "y.json", "--drift-limit", "0.5"]), {
    runs: 2,
    out: "x.json",
    compare: "y.json",
    driftLimit: 0.5,
    drift: false,
  });
  assert.equal(parseArgs(["--drift"]).drift, true);
  assert.equal(parseArgs(["--runs", "2", "--drift"]).drift, true);
  assert.throws(() => parseArgs(["--runs", "0"]), /--runs needs a positive integer/);
  assert.throws(() => parseArgs(["--runs", "1.5"]), /--runs needs a positive integer/);
  assert.throws(() => parseArgs(["--runs", "nope"]), /--runs needs a positive integer/);
  assert.throws(() => parseArgs(["--out"]), /--out needs a path/);
  assert.throws(() => parseArgs(["--compare"]), /--compare needs a path/);
  assert.throws(() => parseArgs(["--drift-limit"]), /--drift-limit needs a non-negative number/);
  assert.throws(() => parseArgs(["--drift-limit", "-0.1"]), /--drift-limit needs a non-negative number/);
  assert.throws(() => parseArgs(["--wat"]), /unknown flag --wat/);
});

test("committed baseline file matches the schema", async () => {
  const { validateBaseline } = await bench();
  const raw = fs.readFileSync(path.join(here, "../../docs/benchmark-baseline.json"), "utf8");
  const obj = JSON.parse(raw);
  assert.deepEqual(validateBaseline(obj), []);
  assert.equal(obj.runs.length, 5);
  assert.ok(!/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(raw), "baseline leaks an absolute path");
});

test("committed tauri baseline file matches the schema", async () => {
  const { validateBaseline } = await bench();
  const raw = fs.readFileSync(path.join(here, "../../docs/benchmark-tauri.json"), "utf8");
  const obj = JSON.parse(raw);
  assert.deepEqual(validateBaseline(obj), []);
  assert.equal(obj.runs.length, 5);
  assert.ok(!/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(raw), "tauri baseline leaks an absolute path");
});

test("committed M05 rust baseline is the warm re-measure of e807c54", async () => {
  const { validateBaseline } = await bench();
  const raw = fs.readFileSync(path.join(here, "../../docs/benchmark-rust.json"), "utf8");
  const obj = JSON.parse(raw);
  assert.equal(obj.app, "electron+rust");
  assert.ok(obj.commit.startsWith("e807c54"));
  assert.equal(obj.method.profile, "warm");
  assert.equal(obj.runs.length, 5);
  assert.deepEqual(validateBaseline(obj), []);
  assert.ok(!/[A-Za-z]:\\\\|\/Users\/|\/home\//.test(raw), "rust baseline leaks an absolute path");
});

test("runEnv: every run of one execution shares the temp root's LEARNER_USER_DATA and WEBVIEW2_USER_DATA_FOLDER", async () => {
  const { runEnv } = await bench();
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), "proxi-bench-test-"));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "proxi-bench-test-"));
  try {
    const repo1 = path.join(tmp1, "repo");
    const appRoot = path.join(here, "..");
    const warmup = runEnv({ tmp: tmp1, repo: repo1, cdpPort: 1111, appRoot, proxiBin: "proxi.exe" });
    const measured = runEnv({ tmp: tmp1, repo: repo1, cdpPort: 2222, appRoot, proxiBin: "proxi.exe" });
    assert.equal(warmup.LEARNER_USER_DATA, measured.LEARNER_USER_DATA);
    assert.equal(warmup.WEBVIEW2_USER_DATA_FOLDER, measured.WEBVIEW2_USER_DATA_FOLDER);
    assert.ok(warmup.LEARNER_USER_DATA.startsWith(tmp1));
    assert.ok(warmup.WEBVIEW2_USER_DATA_FOLDER.startsWith(tmp1));
    assert.equal(warmup.LEARNER_REPO_ROOT, repo1);
    assert.notEqual(warmup.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS, measured.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS);

    const other = runEnv({ tmp: tmp2, repo: path.join(tmp2, "repo"), cdpPort: 3333, appRoot, proxiBin: "proxi.exe" });
    assert.notEqual(other.LEARNER_USER_DATA, warmup.LEARNER_USER_DATA);
    assert.notEqual(other.WEBVIEW2_USER_DATA_FOLDER, warmup.WEBVIEW2_USER_DATA_FOLDER);
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("withTempRoot: one temp root per execution, removed on success and when a run throws", async () => {
  const { withTempRoot } = await bench();
  let seen: string | undefined;
  const result = await withTempRoot(async (tmp: string) => {
    seen = tmp;
    assert.equal(fs.existsSync(tmp), true);
    return 42;
  }, "proxi-bench-test-");
  assert.equal(result, 42);
  assert.ok(seen);
  assert.equal(fs.existsSync(seen), false);

  let failedRoot: string | undefined;
  await assert.rejects(
    withTempRoot(async (tmp: string) => {
      failedRoot = tmp;
      assert.equal(fs.existsSync(tmp), true);
      throw new Error("run 2/5 failed");
    }, "proxi-bench-test-"),
    /run 2\/5 failed/,
  );
  assert.ok(failedRoot);
  assert.equal(fs.existsSync(failedRoot), false);
});

