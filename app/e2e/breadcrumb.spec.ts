import { expect, test, type Page } from "@playwright/test";

const path = (page: Page) => page.locator('header.topbar nav[aria-label="Percorso"]');
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function startSession(page: Page): Promise<string> {
  await page.goto("/#/c/demo");
  await page.getByTestId("next-action").click();
  await expect(page).toHaveURL(/#\/s\//);
  const id = page.url().split("#/s/")[1];
  await expect(async () => {
    const s = await (await page.request.get(`/api/sessions/${id}`)).json();
    const ask = s.items.find((i: { kind: string }) => i.kind === "ask");
    expect(ask).toBeTruthy();
    const res = await page.request.post(`/api/sessions/${id}/answer`, {
      headers: { "x-learner-client": "1" },
      data: { requestId: ask.requestId, kind: "ask", answer: { selected: ["no"] } },
    });
    expect(res.ok()).toBe(true);
  }).toPass();
  await expect(page.getByText("sono il docente")).toBeVisible();
  return id;
}

async function closeOpenSessions(page: Page) {
  const list = await (await page.request.get("/api/sessions")).json();
  for (const s of list)
    if (s.status !== "closed") await page.request.post(`/api/sessions/${s.id}/close`, { headers: { "x-learner-client": "1" } });
}

async function freshSession(page: Page): Promise<string> {
  await closeOpenSessions(page);
  return startSession(page);
}

test.afterEach(async ({ page }) => {
  await closeOpenSessions(page);
});

test("lesson path shows Proxi > Demo > lesson title, links navigate up, and no Indietro button/link", async ({ page }) => {
  await page.route(/\/api\/lesson\?path=/, (route) =>
    route.fulfill({ json: { metadata: { lessonNumber: 1, topic: "demo", title: "Il primo passo" }, nodes: [] } }),
  );
  await page.route(/\/api\/doc\?path=/, (route) => route.fulfill({ json: { html: "<p>corpo</p>" } }));

  const url = "/#/l/courses%2Fdemo%2Flessons%2F01-il-primo-passo.html";
  await page.goto(url);
  await expect(path(page)).toHaveText(/^Proxi\s*›\s*Demo\s*›\s*Il primo passo$/);
  await expect(page.getByRole("button", { name: "Indietro" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Indietro" })).toHaveCount(0);

  await path(page).getByRole("link", { name: "Demo" }).click();
  await expect(page).toHaveURL(/#\/c\/demo$/);

  await page.goto(url);
  await expect(path(page)).toHaveText(/^Proxi\s*›\s*Demo\s*›\s*Il primo passo$/);
  await path(page).getByRole("link", { name: "Proxi" }).click();
  await expect(page).toHaveURL(/#\/$/);
});

test("Sintesi path shows Proxi > Demo > Sintesi: title and no Indietro button/link", async ({ page }) => {
  await page.route(/\/api\/reference\?path=/, (route) =>
    route.fulfill({ json: { title: "Vettori", slug: "vettori", nodes: [], formulas: [], misconceptions: [] } }),
  );

  await page.goto("/#/r/courses%2Fdemo%2Freference%2Fsintesi.html");
  await expect(path(page)).toHaveText(/^Proxi\s*›\s*Demo\s*›\s*Sintesi:\s*Vettori$/);
  await expect(page.getByRole("button", { name: "Indietro" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Indietro" })).toHaveCount(0);
});

test("lezione singola path shows plain-text Lezioni singole segment", async ({ page }) => {
  await page.route(/\/api\/lesson\?path=/, (route) =>
    route.fulfill({ json: { metadata: { lessonNumber: 2, topic: "lezioni-singole", title: "Entropia di Shannon" }, nodes: [] } }),
  );
  await page.route(/\/api\/doc\?path=/, (route) => route.fulfill({ json: { html: "<p>corpo</p>" } }));

  await page.goto("/#/l/courses%2Flezioni-singole%2Flessons%2F0002-entropia.html");
  await expect(path(page)).toHaveText(/^Proxi\s*›\s*Lezioni singole\s*›\s*Entropia di Shannon$/);
  await expect(path(page).getByRole("link", { name: "Lezioni singole" })).toHaveCount(0);
  await expect(path(page).getByText("Lezioni singole")).toBeVisible();
});

test("exercise puts commands in top bar, drops its header, and links back to its session when ?s= is present", async ({ page }) => {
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

  await page.goto("/#/e/demo/01-combinazioni-lineari");
  const bar = page.locator("header.topbar");
  await expect(bar.getByRole("button", { name: "Esegui test" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Apri in VS Code" })).toBeVisible();
  await expect(page.getByTestId("exercise-page").locator("header")).toHaveCount(0);
  await expect(path(page)).toHaveText(/^Proxi\s*›\s*Demo\s*›\s*01-combinazioni-lineari$/);

  const id = await freshSession(page);
  const { title } = await (await page.request.get(`/api/sessions/${id}`)).json();

  await page.goto(`/#/e/demo/01-combinazioni-lineari?s=${id}`);
  await expect(path(page)).toHaveText(new RegExp(`^Proxi\\s*›\\s*${esc(title)}\\s*›\\s*01-combinazioni-lineari$`));
  const sessionLink = path(page).locator(`a[href="#/s/${id}"]`);
  await expect(sessionLink).toHaveText(title);
  await expect(page.getByText("Torna alla sessione")).toHaveCount(0);
  await sessionLink.click();
  await expect(page).toHaveURL(new RegExp(`#/s/${id}$`));
});

test("session path ends with the session title while top bar keeps status and Piano/Esercizi without h1", async ({ page }) => {
  const id = await freshSession(page);
  const { title } = await (await page.request.get(`/api/sessions/${id}`)).json();

  await expect(path(page).locator('[aria-current="page"]')).toHaveText(title);
  await expect(path(page)).toHaveText(new RegExp(`^Proxi\\s*›\\s*Demo\\s*›\\s*${esc(title)}$`));

  const bar = page.locator("header.topbar");
  await expect(bar.locator('span[role="status"][aria-live="polite"]')).toBeVisible();
  await expect(bar.getByRole("button", { name: "Piano", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: /^Esercizi/ })).toBeVisible();
  await expect(bar.locator("h1")).toHaveCount(0);
});
