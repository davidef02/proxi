import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { proxiBinary } from "../test/binary.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const orderingNode = {
  nodeId: "ord",
  title: "Ordine",
  tier: "derivation",
  content: "x",
  quiz: {
    question: "In che ordine?",
    type: "ordering",
    steps: ["Uno", "Due", "Tre", "Quattro", "Cinque"],
    explanation: "In ordine.",
  },
};

const fillInNode = {
  nodeId: "fill",
  title: "Spazi",
  tier: "derivation",
  content: "y",
  quiz: {
    question: "Completa",
    type: "fill-in",
    text: "Una ___ associa a ogni input un solo ___.",
    blanks: [["funzione"], ["output", "uscita"]],
    explanation: "Definizione.",
  },
};

let data: string;

function lesson(args: string[]): string {
  return execFileSync(proxiBinary(), ["lesson", ...args], {
    cwd: data,
    env: { ...process.env, LEARNER_DATA_ROOT: data, LEARNER_REPO_ROOT: "" },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function init(topic: string): string {
  const stdout = lesson(["init", "--topic", topic]);
  return JSON.parse(stdout).filePath as string;
}

function append(file: string, node: object): void {
  fs.writeFileSync(path.join(data, "node.json"), JSON.stringify(node));
  lesson(["append", "--lesson", file, "--node-file", "node.json"]);
}

async function open(page: Page, file: string): Promise<void> {
  await page.route("https://cdn.jsdelivr.net/**", (r) => r.abort());
  await page.goto(pathToFileURL(path.resolve(data, file)).href);
}

function orderingHelpers(page: Page) {
  const quiz = page.locator('.step-quiz[data-quiz-type="ordering"]');
  const items = quiz.locator(".quiz-order-item");
  const order = () => items.evaluateAll((els) => els.map((e) => Number(e.getAttribute("data-step"))));

  async function solve(): Promise<void> {
    for (let p = 0; p < 5; p++) {
      const j = (await order()).indexOf(p);
      for (let k = j; k >= p + 1; k--) {
        await items.nth(k).locator(".quiz-order-up").click();
      }
    }
  }

  return { quiz, items, order, solve };
}

test.beforeEach(() => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), "proxi-quiz-"));
});

test.afterEach(() => {
  fs.rmSync(data, { recursive: true, force: true, maxRetries: 3 });
});

test("ordering: the right order is corretta, 3 of 5 is parziale with the misplaced steps marked", async ({ page }) => {
  const file = init("Quiz");
  append(file, orderingNode);
  await open(page, file);

  const { quiz, items, order, solve } = orderingHelpers(page);
  const initialOrder = await order();

  await items.nth(1).locator(".quiz-order-up").focus();
  await page.keyboard.press("Enter");
  expect(await order()).toEqual([initialOrder[1], initialOrder[0], ...initialOrder.slice(2)]);
  await expect(items.nth(0).locator(".quiz-order-down")).toBeFocused();

  await solve();
  expect(await order()).toEqual([0, 1, 2, 3, 4]);

  await quiz.locator(".quiz-check-btn").click();
  const banner = quiz.locator(".quiz-feedback-banner");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("data-result", "corretta");
  await expect(quiz.locator(".quiz-order-item.is-placed")).toHaveCount(5);

  await quiz.locator(".quiz-retry-btn").click();
  await expect(banner).toBeHidden();

  await items.nth(3).locator(".quiz-order-down").click();
  expect(await order()).toEqual([0, 1, 2, 4, 3]);

  await quiz.locator(".quiz-check-btn").click();
  await expect(banner).toHaveAttribute("data-result", "parziale");
  await expect(quiz.locator(".quiz-order-item.is-misplaced")).toHaveCount(2);
  await expect(items.nth(3)).toHaveClass(/is-misplaced/);
  await expect(items.nth(4)).toHaveClass(/is-misplaced/);
  await expect(quiz.locator(".quiz-order-item.is-placed")).toHaveCount(3);
});

test("fill-in: case, accents and spaces are ignored, a wrong blank is marked, the solution can be shown", async ({ page }) => {
  const file = init("Spazi");
  append(file, fillInNode);
  await open(page, file);

  const quiz = page.locator('.step-quiz[data-quiz-type="fill-in"]');
  const blanks = quiz.locator(".quiz-blank");
  const banner = quiz.locator(".quiz-feedback-banner");

  await blanks.nth(0).fill("Funzione");
  await blanks.nth(1).fill("sbagliato");
  await quiz.locator(".quiz-check-btn").click();

  await expect(blanks.nth(0)).toHaveClass(/is-blank-ok/);
  await expect(blanks.nth(1)).toHaveClass(/is-blank-wrong/);
  await expect(blanks.nth(1)).toHaveAttribute("aria-invalid", "true");
  await expect(banner).toHaveAttribute("data-result", "sbagliata");

  await quiz.locator(".quiz-retry-btn").click();
  await blanks.nth(1).fill("  Uscità ");
  await quiz.locator(".quiz-check-btn").click();
  await expect(banner).toHaveAttribute("data-result", "corretta");

  const solution = quiz.locator(".quiz-solution");
  await expect(solution).toBeHidden();
  await quiz.locator(".quiz-solution-btn").click();
  await expect(solution).toBeVisible();
  await expect(solution).toContainText("funzione");
});

test("an ordering node appended to an old lesson works after regeneration", async ({ page }) => {
  fs.mkdirSync(path.join(data, "assets"));
  const oldTemplate = path.join(repoRoot, "crates/proxi/tests/fixtures/lesson-template-before-quiz-types.html");
  const overridePath = path.join(data, "assets/lesson-template.html");
  fs.copyFileSync(oldTemplate, overridePath);

  const file = init("Vecchia");
  const rawOld = fs.readFileSync(path.resolve(data, file), "utf8");
  expect(rawOld).not.toContain("proxi-quiz-types");

  fs.unlinkSync(overridePath);
  append(file, orderingNode);
  await open(page, file);

  const { quiz, solve } = orderingHelpers(page);
  await solve();
  await quiz.locator(".quiz-check-btn").click();
  await expect(quiz.locator(".quiz-feedback-banner")).toHaveAttribute("data-result", "corretta");
});
