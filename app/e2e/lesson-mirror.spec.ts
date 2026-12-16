import { expect, test } from "@playwright/test";

test("the lesson reader mirrors ordering and fill-in quizzes with the solution folded", async ({ page }) => {
  const nodes = [
    {
      nodeId: "ord",
      title: "Ordine",
      tier: "derivation",
      content: "x",
      quiz: {
        question: "In che ordine?",
        type: "ordering",
        steps: ["Zeta primo", "Alfa secondo", "Beta terzo"],
        explanation: "Perché sì.",
      },
    },
    {
      nodeId: "fill",
      title: "Spazi",
      tier: "derivation",
      content: "y",
      quiz: {
        question: "Completa",
        type: "fill-in",
        text: "Una ___ associa un ___.",
        blanks: [["funzione"], ["valore", "output"]],
        explanation: "Definizione.",
      },
    },
  ];

  await page.route(/\/api\/lesson\?path=/, (route) =>
    route.fulfill({
      json: {
        metadata: { title: "Quiz", lessonNumber: 1, topic: "Quiz", slug: "quiz" },
        nodes,
      },
    }),
  );

  await page.goto("/#/l/courses%2Fdemo%2Flessons%2F0001-quiz.html");

  const ord = page.locator("#node-ord");
  await ord.getByText("Domanda di verifica").click();
  await expect(ord.locator(".node-quiz-items li")).toHaveText([
    "Alfa secondo",
    "Beta terzo",
    "Zeta primo",
  ]);
  await expect(ord.locator(".node-quiz-solution")).not.toBeVisible();
  await ord.getByText("Mostra la risposta").click();
  await expect(ord.locator(".node-quiz-solution li")).toHaveText([
    "Zeta primo",
    "Alfa secondo",
    "Beta terzo",
  ]);

  const fill = page.locator("#node-fill");
  await fill.getByText("Domanda di verifica").click();
  await expect(fill.getByText(/⟨1⟩/)).toBeVisible();
  await expect(fill.getByText(/⟨2⟩/)).toBeVisible();
  await fill.getByText("Mostra la risposta").click();
  await expect(fill.locator('.node-quiz-solution [data-streamdown="strong"]')).toHaveText(["funzione", "valore"]);
});

test("the lesson reader mirrors classification and free questions with the answers folded", async ({ page }) => {
  const nodes = [
    {
      nodeId: "cls",
      title: "Classificazione",
      tier: "derivation",
      content: "x",
      quiz: {
        question: "Pari o dispari?",
        type: "classification",
        categories: ["Pari", "Dispari"],
        cases: [
          { text: "Due", category: "Pari" },
          { text: "Tre", category: "Dispari" },
        ],
        explanation: "Definizione.",
      },
    },
    {
      nodeId: "exp",
      title: "Spiega",
      tier: "derivation",
      content: "y",
      quiz: {
        question: "Perché resta pari?",
        type: "explain",
        modelAnswer: "Perché la **somma** resta pari.",
        explanation: "Chiusura.",
      },
    },
  ];

  await page.route(/\/api\/lesson\?path=/, (route) =>
    route.fulfill({
      json: {
        metadata: { title: "Quiz", lessonNumber: 1, topic: "Quiz", slug: "quiz" },
        nodes,
      },
    }),
  );

  await page.goto("/#/l/courses%2Fdemo%2Flessons%2F0001-quiz.html");

  const cls = page.locator("#node-cls");
  await cls.getByText("Domanda di verifica").click();
  await expect(cls.locator(".node-quiz-cases li")).toHaveText(["Due", "Tre"]);
  await expect(cls.getByText("Classifica ogni caso: Pari · Dispari")).toBeVisible();
  await expect(cls.locator(".node-quiz-solution")).not.toBeVisible();
  await cls.getByText("Mostra la risposta").click();
  await expect(cls.locator(".node-quiz-solution li")).toHaveText([
    "Due → Pari",
    "Tre → Dispari",
  ]);

  const exp = page.locator("#node-exp");
  await exp.getByText("Domanda di verifica").click();
  await expect(exp.locator(".node-quiz-model")).not.toBeVisible();
  await exp.getByText("Mostra la risposta").click();
  await expect(exp.locator(".node-quiz-model")).toBeVisible();
  await expect(exp.locator(".node-quiz-model")).toContainText("somma");
});
