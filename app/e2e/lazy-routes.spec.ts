import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";

const BASE = `http://127.0.0.1:${Number(process.env.E2E_PORT) || 4399}`;
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function readAllowedScripts(): Set<string> {
  const html = fs.readFileSync(path.join(repo, "app/web/dist/index.html"), "utf8");
  const allowed = new Set<string>();
  for (const m of html.matchAll(/<script type="module"[^>]*src="([^"]+)"/g)) {
    allowed.add(new URL(m[1], BASE).href);
  }
  for (const m of html.matchAll(/<link rel="modulepreload"[^>]*href="([^"]+)"/g)) {
    allowed.add(new URL(m[1], BASE).href);
  }
  return allowed;
}

function trackScripts(page: Page): string[] {
  const scripts: string[] = [];
  page.on("request", (req) => {
    if (req.resourceType() === "script") scripts.push(req.url());
  });
  return scripts;
}

test("course page requests only the entry script and modulepreload chunks", async ({ page }) => {
  const allowed = readAllowedScripts();
  const scripts = trackScripts(page);

  await page.goto("/#/c/demo");
  await expect(page.getByTestId("next-action")).toBeEnabled();

  const extra = scripts.filter((u) => !allowed.has(u));
  expect(extra).toEqual([]);
});

test("every lazy route requests a lazy chunk and renders its page", async ({ page }) => {
  const allowed = readAllowedScripts();
  const scripts = trackScripts(page);

  const openLazy = async (url: string, ready: () => Promise<void>) => {
    await page.goto("about:blank");
    scripts.length = 0;
    await page.goto(url);
    await ready();
    expect(scripts.some((u) => !allowed.has(u)), `expected lazy chunk for ${url}, got ${scripts.join(", ")}`).toBe(true);
  };

  await openLazy("/#/", async () => {
    await expect(page.getByRole("button", { name: "Impostazioni della mappa" })).toBeVisible();
  });

  await openLazy("/#/l/courses/demo/lessons/01-il-primo-passo.html", async () => {
    await expect(page.locator("main [role=status], main [role=alert]").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Indietro" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Indietro" })).toHaveCount(0);
  });

  await openLazy("/#/r/courses/demo/reference/sintesi.html", async () => {
    await expect(page.locator("main [role=status], main [role=alert]").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Indietro" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Indietro" })).toHaveCount(0);
  });

  await openLazy("/#/guida-anki", async () => {
    await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();
  });

  await page.route("**/api/exercises/demo/01-combinazioni-lineari", (route) =>
    route.fulfill({
      json: {
        info: {
          course: "demo",
          name: "01-combinazioni-lineari",
          dir: "courses/demo/exercises/01-combinazioni-lineari",
          files: ["esercizio.py"],
        },
        files: [{ path: "esercizio.py", content: "# TODO\n", readOnly: false, version: "v1" }],
      },
    }),
  );
  await openLazy("/#/e/demo/01-combinazioni-lineari", async () => {
    await expect(page.getByTestId("exercise-page")).toBeVisible();
  });

  await page.goto("about:blank");
  scripts.length = 0;
  await page.goto("/#/c/demo");
  const primary = page.getByTestId("next-action");
  await expect(primary).toBeEnabled();
  await primary.click();
  await expect(page).toHaveURL(/#\/s\//);
  await expect(page.getByText(/flashcard Anki/).first()).toBeVisible();
  expect(scripts.some((u) => !allowed.has(u)), "expected lazy chunk for session route").toBe(true);
});
