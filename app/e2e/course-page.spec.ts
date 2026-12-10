import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import type { CourseOverview, MapNode, SessionSummary } from "../shared/protocol.ts";

// Never click next-action unmocked: it starts a session on the shared server.
async function mockCourse(page: Page) {
  await page.route("**/api/courses", async (route) => {
    const res = await route.fetch();
    const list: CourseOverview[] = await res.json();
    const demo = list.find((c) => c.slug === "demo")!;
    demo.hasExercises = true;
    demo.orphans = [
      {
        title: "Approfondimento fuori piano",
        slug: "approfondimento-fuori-piano",
        lessonPath: "courses/demo/lessons/99-approfondimento-fuori-piano.html",
      },
    ];
    await route.fulfill({ response: res, json: list });
  });

  // Midday UTC, so the it-IT date is "28 ottobre" in any timezone.
  const nodes: MapNode[] = [
    {
      key: "demo/il-primo-passo#N1",
      course: "demo",
      lessonSlug: "il-primo-passo",
      lessonTitle: "Il primo passo",
      lessonNumber: 1,
      lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
      nodeId: "N1",
      title: "Concetto 1",
      tier: "axiom",
      attempts: 1,
      status: "solid",
      lastAt: "2026-10-20T12:00:00.000Z",
    },
    {
      key: "demo/il-primo-passo#N2",
      course: "demo",
      lessonSlug: "il-primo-passo",
      lessonTitle: "Il primo passo",
      lessonNumber: 1,
      lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
      nodeId: "N2",
      title: "Concetto 2",
      tier: "axiom",
      attempts: 1,
      status: "solid",
      lastAt: "2026-10-28T12:00:00.000Z",
    },
    {
      key: "demo/il-primo-passo#N3",
      course: "demo",
      lessonSlug: "il-primo-passo",
      lessonTitle: "Il primo passo",
      lessonNumber: 1,
      lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
      nodeId: "N3",
      title: "Concetto 3",
      tier: "axiom",
      attempts: 1,
      status: "shaky",
      lastAt: "2026-10-25T12:00:00.000Z",
    },
  ];
  await page.route("**/api/map", (route) => route.fulfill({ json: { nodes, edges: [] } }));

  await page.route("**/api/exercises/demo", (route) =>
    route.fulfill({
      json: [
        { course: "demo", name: "01-combinazioni-lineari", dir: "courses/demo/exercises/01-combinazioni-lineari", files: [] },
        { course: "demo", name: "02-basi-e-sottospazi", dir: "courses/demo/exercises/02-basi-e-sottospazi", files: [], final: true },
      ],
    }),
  );
}

const fold = (page: Page, title: string) =>
  page.locator("details").filter({ has: page.locator("summary", { hasText: title }) });

async function mockAnkiOffline(page: Page) {
  await page.route(
    (u) => u.pathname === "/api/anki",
    (r) => r.fulfill({ json: { online: false } }),
  );
}

async function mockAnki(page: Page, due: number) {
  await page.route(
    (u) => u.pathname === "/api/anki" && u.searchParams.get("course") === "demo",
    (r) => r.fulfill({ json: { online: true, due, learning: 0, newCards: 0, total: 20, deck: "Proxi::Demo", deckExists: true } }),
  );
}

async function inProgress(page: Page) {
  await page.route("**/api/courses", async (route) => {
    const res = await route.fetch();
    const list: CourseOverview[] = await res.json();
    const demo = list.find((c) => c.slug === "demo")!;
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
    await route.fulfill({ response: res, json: list });
  });
  await page.route("**/api/map", (route) => route.fulfill({ json: { nodes: [], edges: [] } }));
}

async function captureSessions(page: Page, open?: SessionSummary[]) {
  const holder: { body?: unknown } = {};
  await page.route("**/api/sessions", (route) => {
    const method = route.request().method();
    if (method === "POST") {
      holder.body = route.request().postDataJSON();
      return route.fulfill({ json: { id: "e2e-fake" } });
    }
    if (open && method === "GET") return route.fulfill({ json: open });
    return route.fallback();
  });
  return holder;
}

test("course page: one primary action, quiet subtext, secondary sections folded", async ({ page }) => {
  await mockCourse(page);
  await mockAnkiOffline(page);
  await page.goto("/#/c/demo");

  // AC1: one primary button, quiet subtext with progress count and last study date.
  const hero = page.getByTestId("next-action");
  await expect(hero).toBeVisible();
  const primary = page.locator("main .bg-primary");
  await expect(primary).toHaveCount(1);
  expect(await primary.evaluate((el) => el.getAttribute("data-testid"))).toBe("next-action");
  await expect(hero).toHaveText(/^(Inizia la lezione 1|Continua)/);

  const sub = page.getByTestId("action-subtext");
  await expect(sub).toContainText("ultimo studio 28 ottobre");
  await expect(sub).toContainText(/\d+ fatte · ultimo studio 28 ottobre/);
  await expect(page.getByText(/ultimo studio/)).toHaveCount(1);
  await expect(page.getByText(/lezioni fatte/)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Lezioni", exact: true })).toHaveText("Lezioni");

  // AC5: obsolete hero/row/progress chrome is gone; Anki offline keeps alt-action absent.
  await expect(page.getByText("Come stai andando")).toHaveCount(0);
  await expect(page.getByText("Consigliato ora")).toHaveCount(0);
  await expect(page.getByTestId("quiet-actions")).toHaveCount(0);
  await expect(page.getByTestId("review-action")).toHaveCount(0);
  await expect(page.getByTestId("alt-action")).toHaveCount(0);
  await expect(sub).toContainText("Apri Anki per ripassare");

  // Secondary sections are closed accordions that open on click.
  for (const [title, content] of [
    ["Fuori dal piano (1)", "Approfondimento fuori piano"],
    ["Esercizi (2)", "01-combinazioni-lineari"],
  ] as const) {
    const d = fold(page, title);
    await expect(d).toHaveCount(1);
    await expect(d).not.toHaveAttribute("open");
    await expect(d.getByText(content)).toBeHidden();
    await d.locator("summary").click();
    await expect(d).toHaveAttribute("open", "");
    await expect(d.getByText(content)).toBeVisible();
  }
  await expect(fold(page, "Esercizi").getByText("Chiedi esercizi o lasciali scegliere")).toBeVisible();
  await expect(fold(page, "Esercizi").getByText("finale")).toBeVisible();

  // Order: Da rinforzare precedes Lezioni, which precedes every accordion; labels are not uppercased.
  expect(
    await page.evaluate(() => {
      const hs = [...document.querySelectorAll("h2")];
      const reinforce = hs.find((e) => e.textContent === "Da rinforzare")!;
      const lessons = hs.find((e) => e.textContent === "Lezioni")!;
      const d = document.querySelector("details")!;
      return !!(
        (reinforce.compareDocumentPosition(lessons) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        (lessons.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING)
      );
    }),
  ).toBe(true);
  expect(
    await page.getByRole("heading", { name: "Lezioni", exact: true }).evaluate((el) => getComputedStyle(el).textTransform),
  ).toBe("none");
});

test("AC4 (#87): the ⋯ menu starts the same sessions as before", async ({ page }) => {
  await mockCourse(page);
  const holder = await captureSessions(page);
  await page.goto("/#/c/demo");

  const bar = page.locator("header.topbar");
  const trigger = bar.getByRole("button", { name: "Altre azioni del corso" });
  await expect(trigger).toHaveText("⋯");
  await trigger.click();

  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(page.locator("header.topbar > div")).toHaveCount(1);
  expect(await menu.getByRole("menuitem").allTextContents()).toEqual(["Lezione libera", "Riorganizza corso", "Esercizi"]);
  const mBox = (await menu.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(mBox.y).toBeGreaterThan(0);
  expect(mBox.x).toBeGreaterThanOrEqual(0);
  expect(mBox.x + mBox.width).toBeLessThanOrEqual(vp.width);
  for (const item of await menu.getByRole("menuitem").all()) {
    const ib = (await item.boundingBox())!;
    expect(ib.y).toBeGreaterThanOrEqual(36);
    expect(
      await page.evaluate(
        ([x, y]) => document.elementFromPoint(x, y)?.getAttribute("role") === "menuitem",
        [ib.x + ib.width / 2, ib.y + ib.height / 2],
      ),
    ).toBe(true);
  }

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await trigger.click();
  await expect(menu).toBeVisible();
  await page.getByRole("heading", { name: "Lezioni", exact: true }).click();
  await expect(menu).toHaveCount(0);

  for (const [name, expected] of [
    ["Lezione libera", { kind: "teach", course: "demo", target: { mode: "free" } }],
    ["Riorganizza corso", { kind: "plan", course: "demo", chapterTitle: "Demo" }],
    ["Esercizi", { kind: "practice", course: "demo", practiceNodes: [] }],
  ] as const) {
    holder.body = undefined;
    await page.goto("/#/c/demo");
    await trigger.click();
    await page.getByRole("menuitem", { name }).click();
    await expect.poll(() => holder.body).toMatchObject(expected);
    await expect(page).toHaveURL(/#\/s\/e2e-fake$/);
  }
});

test("AC1 (#49): one Esercizi action starts a practice session", async ({ page }) => {
  await mockCourse(page);
  // the session is never created on the shared server: capture the body, fake the id
  const holder = await captureSessions(page);
  await page.goto("/#/c/demo");

  await expect(page.getByRole("button", { name: /ripasso in app|fammi fare esercizi/i })).toHaveCount(0);
  await page.locator("header.topbar").getByRole("button", { name: "Altre azioni del corso" }).click();
  await expect(page.getByRole("menuitem", { name: "Esercizi" })).toHaveCount(1);
  await expect(page.getByTestId("exercises-action")).toHaveText("Esercizi");

  await page.getByTestId("exercises-action").click();

  await expect.poll(() => holder.body).toMatchObject({ kind: "practice", course: "demo", practiceNodes: [] });
});

test("AC2 (#87): small backlog keeps Continua first", async ({ page }) => {
  await inProgress(page);
  await mockAnki(page, 3);
  await page.goto("/#/c/demo");

  await expect(page.getByTestId("next-action")).toContainText("Continua · Il primo passo");
  await expect(page.getByTestId("next-action")).toHaveText(/^Continua · Il primo passo/);
  await expect(page.getByTestId("alt-action")).toHaveText("oppure Ripasso · 3 card");
});

test("AC2 (#87): a large backlog puts Ripasso first", async ({ page }) => {
  await inProgress(page);
  await mockAnki(page, 12);
  await page.goto("/#/c/demo");

  await expect(page.getByTestId("next-action")).toHaveText(/^Ripasso · 12 card/);
  await expect(page.getByTestId("alt-action")).toHaveText("oppure Continua · Il primo passo");
});

test("AC3 (#87): Continua resumes an open session, else starts one", async ({ page }) => {
  await inProgress(page);
  await mockAnkiOffline(page);
  const now = new Date().toISOString();
  const open: SessionSummary[] = [
    {
      id: "open-1",
      config: { kind: "teach", course: "demo", target: { mode: "existing", lessonPath: "courses/demo/lessons/01-il-primo-passo.html" } },
      title: "x",
      createdAt: now,
      updatedAt: now,
      status: "idle",
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 0 },
    },
  ];
  const holder = await captureSessions(page, open);
  await page.goto("/#/c/demo");

  await page.getByTestId("next-action").click();
  await expect(page).toHaveURL(/#\/s\/open-1$/);
  expect(holder.body).toBeUndefined();

  open.length = 0;
  await page.goto("/#/c/demo");
  await page.getByTestId("next-action").click();
  await expect.poll(() => holder.body).toMatchObject({
    kind: "teach",
    course: "demo",
    target: { mode: "existing", lessonPath: "courses/demo/lessons/01-il-primo-passo.html" },
  });
  await expect(page).toHaveURL(/#\/s\/e2e-fake$/);
});

test("AC3 (#87): Ripasso opens Anki", async ({ page }) => {
  await inProgress(page);
  await mockAnki(page, 12);
  let reviewBody: unknown;
  await page.route("**/api/anki/review", (route) => {
    reviewBody = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto("/#/c/demo");

  await page.getByTestId("next-action").click();
  await expect.poll(() => reviewBody).toEqual({ course: "demo" });
  await expect(page.getByRole("status").filter({ hasText: "Ripasso aperto in Anki." })).toBeVisible();

  reviewBody = undefined;
  await mockAnki(page, 3);
  await page.reload();
  await expect(page.getByTestId("alt-action")).toHaveText("oppure Ripasso · 3 card");
  await page.getByTestId("alt-action").click();
  await expect.poll(() => reviewBody).toEqual({ course: "demo" });
  await expect(page.getByRole("status").filter({ hasText: "Ripasso aperto in Anki." })).toBeVisible();
});

test("AC3 (#87): alt-action starts the lesson when Ripasso is primary, and errors surface as alerts", async ({ page }) => {
  await inProgress(page);
  await mockAnki(page, 12);
  const holder = await captureSessions(page);
  await page.goto("/#/c/demo");

  await expect(page.getByTestId("alt-action")).toHaveText("oppure Continua · Il primo passo");
  await page.getByTestId("alt-action").click();
  await expect.poll(() => holder.body).toMatchObject({
    kind: "teach",
    course: "demo",
    target: { mode: "existing", lessonPath: "courses/demo/lessons/01-il-primo-passo.html" },
  });
  await expect(page).toHaveURL(/#\/s\/e2e-fake$/);

  await page.route("**/api/anki/review", (route) => route.fulfill({ status: 500, json: { error: "anki down" } }));
  await page.route("**/api/sessions", (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 500, json: { error: "session fail" } }) : route.fallback(),
  );
  await page.goto("/#/c/demo");

  await page.getByTestId("next-action").click();
  await expect(page.getByRole("alert").filter({ hasText: "anki down" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: "Ripasso aperto in Anki." })).toHaveCount(0);

  await page.locator("header.topbar").getByRole("button", { name: "Altre azioni del corso" }).click();
  await page.getByRole("menuitem", { name: "Lezione libera" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "session fail" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(1);
});

test("D2 (#87): an in-flight primary action disables ⋯ menu items too", async ({ page }) => {
  await inProgress(page);
  await mockAnkiOffline(page);
  let release!: () => void;
  const pending = new Promise<void>((r) => {
    release = r;
  });
  await page.route("**/api/sessions", async (route) => {
    if (route.request().method() === "POST") {
      await pending;
      return route.fulfill({ json: { id: "e2e-fake" } });
    }
    return route.fallback();
  });
  await page.goto("/#/c/demo");

  await page.getByTestId("next-action").click();
  await expect(page.getByTestId("next-action")).toBeDisabled();
  await page.locator("header.topbar").getByRole("button", { name: "Altre azioni del corso" }).click();
  await expect(page.getByRole("menuitem", { name: "Lezione libera" })).toBeDisabled();
  release();
  await expect(page).toHaveURL(/#\/s\/e2e-fake$/);
});

test("course page: no exercises, orphans or concepts → no accordions, exercise action still in the ⋯ menu", async ({ page }) => {
  const ex = page.waitForResponse((r) => r.url().endsWith("/api/exercises/demo"));
  const map = page.waitForResponse((r) => r.url().endsWith("/api/map"));
  await page.goto("/#/c/demo");
  await ex;
  await map;

  await page.locator("header.topbar").getByRole("button", { name: "Altre azioni del corso" }).click();
  await expect(page.getByRole("menu").getByTestId("exercises-action")).toBeVisible();
  await expect(page.locator("details")).toHaveCount(0);
  await expect(page.locator("summary", { hasText: /^Esercizi/ })).toHaveCount(0);
  await expect(page.getByText(/ultimo studio/)).toHaveCount(0);
});

const altro: CourseOverview = { slug: "altro", title: "Altro corso", lessons: [], orphans: [], hasExercises: false, hasMission: false };

async function addAltro(page: Page) {
  await page.route("**/api/courses", async (route) => {
    const res = await route.fetch();
    const list: CourseOverview[] = await res.json();
    await route.fulfill({ response: res, json: [...list, altro] });
  });
}

test("course page in plan state: subtext shows plan count and date, menu hides Riorganizza corso", async ({ page }) => {
  await addAltro(page);
  await mockAnkiOffline(page);
  const node: MapNode = {
    key: "altro/x#N1",
    course: "altro",
    lessonSlug: "x",
    lessonTitle: "X",
    lessonNumber: 1,
    lessonPath: "courses/altro/lessons/01-x.html",
    nodeId: "N1",
    title: "Concetto",
    tier: "axiom",
    attempts: 1,
    status: "solid",
    lastAt: "2026-10-28T12:00:00.000Z",
  };
  await page.route("**/api/map", (route) => route.fulfill({ json: { nodes: [node], edges: [] } }));
  await page.goto("/#/c/altro");

  await expect(page.getByTestId("action-subtext")).toContainText("0/0 lezioni fatte · ultimo studio 28 ottobre");
  await expect(page.getByTestId("next-action")).toHaveText(/^Pianifica le prossime lezioni/);
  await page.locator("header.topbar").getByRole("button", { name: "Altre azioni del corso" }).click();
  expect(await page.getByRole("menu").getByRole("menuitem").allTextContents()).toEqual(["Lezione libera", "Esercizi"]);
  await expect(page.getByText("Come stai andando")).toHaveCount(0);
});

test("course page: switching to a course without exercises drops the previous course's exercises", async ({ page }) => {
  await page.route("**/api/exercises/demo", (route) =>
    route.fulfill({ json: [{ course: "demo", name: "01-combinazioni-lineari", dir: "courses/demo/exercises/01-combinazioni-lineari", files: [] }] }),
  );
  await page.route("**/api/courses", async (route) => {
    const res = await route.fetch();
    const list: CourseOverview[] = await res.json();
    list.find((c) => c.slug === "demo")!.hasExercises = true;
    await route.fulfill({ response: res, json: [...list, altro] });
  });
  await page.goto("/#/c/demo");
  await expect(fold(page, "Esercizi (1)")).toHaveCount(1);

  await page.goto("/#/c/altro");
  await expect(page.getByText("Altro corso").first()).toBeVisible();
  await expect(page.locator("summary", { hasText: /^Esercizi/ })).toHaveCount(0);
});

test("course page: an accordion opened on one course is closed on the next", async ({ page }) => {
  await page.route("**/api/courses", async (route) => {
    const res = await route.fetch();
    const list: CourseOverview[] = await res.json();
    list.find((c) => c.slug === "demo")!.orphans = [
      { title: "Approfondimento fuori piano", slug: "approfondimento-fuori-piano", lessonPath: "courses/demo/lessons/99-approfondimento-fuori-piano.html" },
    ];
    const altroWithOrphan: CourseOverview = {
      ...altro,
      orphans: [{ title: "Extra", slug: "extra", lessonPath: "courses/altro/lessons/99-extra.html" }],
    };
    await route.fulfill({ response: res, json: [...list, altroWithOrphan] });
  });
  await page.goto("/#/c/demo");
  const d = fold(page, "Fuori dal piano (1)");
  await d.locator("summary").click();
  await expect(d).toHaveAttribute("open", "");

  await page.goto("/#/c/altro");
  await expect(page.getByText("Altro corso").first()).toBeVisible();
  await expect(fold(page, "Fuori dal piano (1)")).not.toHaveAttribute("open");
});

test("AC6: course page opens with Anki unreachable, triggers import, shows no error and renders normally", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => consoleErrors.push(err.message));

  const importPromise = page.waitForResponse(
    (res) => res.url().includes("/api/anki/import") && res.request().method() === "POST",
  );

  await page.goto("/#/c/demo");

  const importRes = await importPromise;
  expect(importRes.status()).toBe(200);
  const importJson = await importRes.json();
  expect(importJson.online).toBe(false);

  await expect(page.getByRole("heading", { name: "Demo" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Lezioni", exact: true })).toBeVisible();

  await expect(page.locator(".border-red-500")).toHaveCount(0);
  expect(consoleErrors).toEqual([]);

  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const evidencePath = path.join(repo, "docs/issues/46/evidence/AC6-course-page-anki-offline.png");
  await page.screenshot({ path: evidencePath, fullPage: true });
});

test("AC3: concepts to reinforce are listed by name and open their lesson", async ({ page }) => {
  await mockCourse(page);
  await page.goto("/#/c/demo");

  const r = page.getByTestId("reinforce");
  await expect(r).toBeVisible();
  await expect(r.getByRole("heading", { name: "Da rinforzare" })).toBeVisible();
  await expect(r.getByRole("link")).toHaveCount(1);
  await expect(r.getByRole("link")).toHaveText("Concetto 3");

  await r.getByRole("link").click();
  await expect(page).toHaveURL(/#\/l\/courses%2Fdemo%2Flessons%2F01-il-primo-passo\.html#node-N3$/);
});

test("AC4: no concept to reinforce → no reinforce section", async ({ page }) => {
  const solidNode: MapNode = {
    key: "demo/il-primo-passo#N1",
    course: "demo",
    lessonSlug: "il-primo-passo",
    lessonTitle: "Il primo passo",
    lessonNumber: 1,
    lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
    nodeId: "N1",
    title: "Concetto 1",
    tier: "axiom",
    attempts: 1,
    status: "solid",
    lastAt: "2026-10-20T12:00:00.000Z",
  };
  await page.route("**/api/map", (route) => route.fulfill({ json: { nodes: [solidNode], edges: [] } }));
  await page.route("**/api/exercises/demo", (route) => route.fulfill({ json: [] }));

  const mapRes = page.waitForResponse((r) => r.url().endsWith("/api/map"));
  await page.goto("/#/c/demo");
  await mapRes;

  await expect(page.getByTestId("reinforce")).toHaveCount(0);
  await expect(page.getByText("Da rinforzare")).toHaveCount(0);
});

test("AC3: every shaky concept is listed with its own lesson link, missed ones are not", async ({ page }) => {
  const node = (over: Partial<MapNode>): MapNode => ({
    key: "demo/x#N1",
    course: "demo",
    lessonSlug: "x",
    lessonTitle: "X",
    lessonNumber: 1,
    lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
    nodeId: "N1",
    title: "Concetto",
    tier: "axiom",
    attempts: 1,
    status: "shaky",
    lastAt: "2026-10-20T12:00:00.000Z",
    ...over,
  });
  const nodes: MapNode[] = [
    node({
      key: "demo/il-primo-passo#N1",
      lessonSlug: "il-primo-passo",
      lessonTitle: "Il primo passo",
      nodeId: "N1",
      title: "Primo concetto",
    }),
    node({
      key: "demo/il-secondo-passo#N2",
      lessonSlug: "il-secondo-passo",
      lessonTitle: "Il secondo passo",
      lessonNumber: 2,
      lessonPath: "courses/demo/lessons/02-il-secondo-passo.html",
      nodeId: "N2",
      title: "Secondo concetto",
    }),
    node({
      key: "demo/il-secondo-passo#N3",
      lessonSlug: "il-secondo-passo",
      lessonTitle: "Il secondo passo",
      lessonNumber: 2,
      lessonPath: "courses/demo/lessons/02-il-secondo-passo.html",
      nodeId: "N3",
      title: "Concetto mancato",
      status: "missed",
    }),
  ];
  await page.route("**/api/map", (route) => route.fulfill({ json: { nodes, edges: [] } }));
  await page.route("**/api/exercises/demo", (route) => route.fulfill({ json: [] }));

  const mapRes = page.waitForResponse((r) => r.url().endsWith("/api/map"));
  await page.goto("/#/c/demo");
  await mapRes;

  const r = page.getByTestId("reinforce");
  const links = r.getByRole("link");
  await expect(links).toHaveCount(2);
  await expect(links.nth(0)).toHaveText("Primo concetto");
  await expect(links.nth(0)).toHaveAttribute("href", "#/l/courses%2Fdemo%2Flessons%2F01-il-primo-passo.html#node-N1");
  await expect(links.nth(1)).toHaveText("Secondo concetto");
  await expect(links.nth(1)).toHaveAttribute("href", "#/l/courses%2Fdemo%2Flessons%2F02-il-secondo-passo.html#node-N2");
  await expect(r.getByText("Concetto mancato")).toHaveCount(0);
});

test("AC3: a shaky concept of another course is not listed", async ({ page }) => {
  const node = (over: Partial<MapNode>): MapNode => ({
    key: "demo/x#N1",
    course: "demo",
    lessonSlug: "x",
    lessonTitle: "X",
    lessonNumber: 1,
    lessonPath: "courses/demo/lessons/01-il-primo-passo.html",
    nodeId: "N1",
    title: "Concetto",
    tier: "axiom",
    attempts: 1,
    status: "shaky",
    lastAt: "2026-10-20T12:00:00.000Z",
    ...over,
  });
  const nodes: MapNode[] = [
    node({ title: "Concetto del corso" }),
    node({
      key: "altro/x#N1",
      course: "altro",
      lessonPath: "courses/altro/lessons/01-altro.html",
      title: "Concetto di un altro corso",
    }),
  ];
  await page.route("**/api/map", (route) => route.fulfill({ json: { nodes, edges: [] } }));
  await page.route("**/api/exercises/demo", (route) => route.fulfill({ json: [] }));

  const mapRes = page.waitForResponse((r) => r.url().endsWith("/api/map"));
  await page.goto("/#/c/demo");
  await mapRes;

  const links = page.getByTestId("reinforce").getByRole("link");
  await expect(links).toHaveCount(1);
  await expect(links).toHaveText("Concetto del corso");
});

test("AC1 (#98): a quiet Come configurare Anki link sits beside Ripasso and opens the guide", async ({ page }) => {
  await inProgress(page);
  await mockAnki(page, 12);
  await page.goto("/#/c/demo");

  await expect(page.getByTestId("next-action")).toHaveText(/^Ripasso · 12 card/);
  const link = page.getByTestId("anki-guide-link");
  await expect(link).toBeVisible();
  await expect(link).toHaveText("Come configurare Anki");
  await expect(link).toHaveAttribute("href", "#/guida-anki");
  await expect(link).not.toHaveClass(/\bbg-/);
  await expect(link).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await expect(page.locator("main .bg-primary")).toHaveCount(1);

  await mockAnki(page, 3);
  await page.reload();
  await expect(page.getByTestId("alt-action")).toHaveText("oppure Ripasso · 3 card");
  await expect(link).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(/#\/guida-anki$/);
});

test("AC1 (#98): no guide link when Ripasso is not shown", async ({ page }) => {
  await inProgress(page);
  await mockAnkiOffline(page);
  await page.goto("/#/c/demo");

  await expect(page.getByTestId("action-subtext")).toContainText("Apri Anki per ripassare");
  await expect(page.getByTestId("anki-guide-link")).toHaveCount(0);

  await mockAnki(page, 0);
  await page.reload();
  await expect(page.getByTestId("action-subtext")).toContainText("Niente da ripassare ora");
  await expect(page.getByTestId("anki-guide-link")).toHaveCount(0);
});

