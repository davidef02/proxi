// Verifies Tauri shell startup over CDP: production WebView2 flags (AC2) and single-entry
// backend-URL navigation history with no about:blank (AC3). Run: npm run tauri:build && npm run tauri:startup
import { chromium } from "playwright-core";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { proxiBinary } from "../app/shared/proxi-bin.mjs";

const OPEN_HASH = "#/c/demo";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const EXE = path.join(root, "src-tauri", "target", "release", "proxi-app.exe");

const URL_RE = /^http:\/\/127\.0\.0\.1:\d+/;
const POLL_MS = 50;
const CDP_BUDGET_MS = 60_000;
const START_BUDGET_MS = 90_000;
const EXIT_BUDGET_MS = 15_000;

const fail = (m) => {
  throw new Error(m);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fixed deadline that retries `ok` until it holds, fails when the budget expires. */
async function until(what, budgetMs, ok) {
  const deadline = Date.now() + budgetMs;
  while (true) {
    let good = false;
    try {
      good = await ok();
    } catch (err) {
      if (err?.fatal) throw err;
      good = false;
    }
    if (good) return;
    if (Date.now() > deadline) fail(`${what} within ${budgetMs / 1000} s`);
    await sleep(POLL_MS);
  }
}

const tasklist = (filter) => execFileSync("tasklist", ["/FI", filter, "/NH"], { encoding: "utf8", windowsHide: true });
const alive = (pid) => tasklist(`PID eq ${pid}`).includes(String(pid));

const killTree = (pid) => {
  try {
    execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  } catch {
    /* already gone */
  }
};

const tracked = [];
process.on("exit", () => {
  for (const pid of tracked) killTree(pid);
});

/** Free TCP port for WebView2 DevTools (--remote-debugging-port does not accept 0). */
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function fatal(message) {
  const err = new Error(message);
  err.fatal = true;
  return err;
}

/** Build isolated launch env matching the benchmark mechanism (--enable-automation for CDP cmdline). */
function startupEnv(tmp, cdpPort) {
  const repo = path.join(tmp, "repo");
  fs.cpSync(path.join(root, "app", "test", "fixtures", "repo"), repo, { recursive: true });
  fs.cpSync(path.join(root, "app", "web", "dist"), path.join(repo, "app", "web", "dist"), { recursive: true });
  return {
    ...process.env,
    LEARNER_REPO_ROOT: repo,
    LEARNER_DATA_ROOT: repo,
    LEARNER_PORT: "0",
    LEARNER_OPEN_HASH: OPEN_HASH,
    LEARNER_USER_DATA: path.join(tmp, "userdata"),
    LEARNER_CLAUDE_BIN: process.execPath,
    LEARNER_CLAUDE_BIN_ARGS: JSON.stringify([path.join(root, "app", "test", "fake-claude.mjs")]),
    PROXI_BIN: proxiBinary(root, process.env),
    WEBVIEW2_USER_DATA_FOLDER: path.join(tmp, "webview2"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort} --enable-automation`,
  };
}

/** Spawn the Tauri app, wait for DevTools, connect over CDP, and locate the main page. */
async function launchApp(env, cdpPort) {
  let spawnError;
  let exitInfo;
  const child = spawn(EXE, [], { env, stdio: "inherit" });
  if (child.pid) tracked.push(child.pid);
  child.once("error", (err) => {
    spawnError = err;
  });
  child.once("exit", (code, signal) => {
    exitInfo = { code, signal };
  });

  const checkAlive = () => {
    if (spawnError) throw fatal(`spawn failed: ${spawnError.message}`);
    if (exitInfo) throw fatal(`Tauri app exited prematurely (code=${exitInfo.code}, signal=${exitInfo.signal})`);
  };

  await until("the WebView2 DevTools endpoint answers", CDP_BUDGET_MS, async () => {
    checkAlive();
    const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
    return res.ok;
  });

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${cdpPort}`);
  let page;
  try {
    await until("the app page over CDP", START_BUDGET_MS, () => {
      checkAlive();
      page = (browser.contexts() ?? []).flatMap((c) => c.pages()).find((p) => URL_RE.test(p.url()));
      return page !== undefined;
    });
  } catch (err) {
    await browser.close().catch(() => {});
    throw err;
  }
  return { child, browser, page };
}

/** Close CDP browser, kill the process tree, and remove the temp dir with bounded retries. */
async function cleanup({ browser, child, tmp }) {
  try {
    if (browser) await browser.close();
  } catch {
    /* browser already gone */
  }
  if (child?.pid) {
    killTree(child.pid);
    const idx = tracked.indexOf(child.pid);
    if (idx !== -1) tracked.splice(idx, 1);
    await until("the process tree exits", EXIT_BUDGET_MS, () => !alive(child.pid)).catch(() => {});
  }
  if (tmp) {
    for (let attempt = 1; attempt <= 15; attempt++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
        break;
      } catch (err) {
        if (attempt === 15) throw err;
        await sleep(200);
      }
    }
  }
}

let tmp;
let handles;
try {
  if (!fs.existsSync(EXE)) {
    console.log("src-tauri/target/release/proxi-app.exe not found: building (npm run tauri:build)…");
    if (spawnSync("npm", ["run", "tauri:build"], { stdio: "inherit", shell: true, cwd: root }).status !== 0) {
      fail("npm run tauri:build failed");
    }
  }
  if (!fs.existsSync(EXE)) fail(`no Tauri shell exe at ${EXE}: run npm run tauri:build first`);

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "proxi-tauri-startup-"));
  const cdpPort = await freePort();
  const env = startupEnv(tmp, cdpPort);
  handles = await launchApp(env, cdpPort);

  await handles.page.waitForFunction(() => (document.getElementById("root")?.children.length ?? 0) > 0, null, {
    timeout: 30_000,
  });

  // AC2: Browser.getBrowserCommandLine (only available on a browser-target session)
  const browserCdp = await handles.browser.newBrowserCDPSession();
  const cmdLine = await browserCdp.send("Browser.getBrowserCommandLine");
  const args = cmdLine?.arguments;
  if (!Array.isArray(args)) {
    fail(`Browser.getBrowserCommandLine returned invalid arguments: ${JSON.stringify(cmdLine)}`);
  }
  if (!args.some((a) => typeof a === "string" && a.startsWith("--remote-debugging-port="))) {
    fail(`browser command line missing --remote-debugging-port=: ${JSON.stringify(args)}`);
  }
  if (!args.some((a) => a === "--in-process-gpu")) {
    fail(`browser command line missing --in-process-gpu: ${JSON.stringify(args)}`);
  }
  console.log(`ok [AC2]: Browser.getBrowserCommandLine includes --remote-debugging-port= and --in-process-gpu (${args.length} args)`);

  // AC3: Page.getNavigationHistory has exactly 1 entry (the backend URL) and no about:blank
  const pageCdp = await handles.page.context().newCDPSession(handles.page);
  await pageCdp.send("Page.enable");
  const history = await pageCdp.send("Page.getNavigationHistory");
  const entries = history?.entries;
  if (!Array.isArray(entries) || entries.length !== 1) {
    fail(`expected exactly 1 navigation history entry, got ${entries?.length ?? "none"}: ${JSON.stringify(entries)}`);
  }
  if (entries.some((e) => typeof e?.url === "string" && e.url.startsWith("about:blank"))) {
    fail(`navigation history contains about:blank: ${JSON.stringify(entries)}`);
  }
  const entryUrl = entries[0]?.url ?? "";
  if (!URL_RE.test(entryUrl) || !entryUrl.endsWith("/" + OPEN_HASH)) {
    fail(`navigation history entry ${JSON.stringify(entryUrl)} is not the expected backend URL ending in /${OPEN_HASH}`);
  }
  console.log(`ok [AC3]: Page.getNavigationHistory has 1 entry (${entryUrl}), no about:blank`);
  console.log("tauri startup cdp passed");
} catch (err) {
  console.error(`STARTUP FAIL: ${err?.message || err}`);
  process.exitCode = 1;
} finally {
  await cleanup({ ...handles, tmp }).catch((err) => {
    console.error(`STARTUP FAIL: cleanup: ${err?.message || err}`);
    process.exitCode = 1;
  });
}
