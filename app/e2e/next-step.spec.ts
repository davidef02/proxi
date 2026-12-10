import { expect, test, type Page } from "@playwright/test";
import type { CourseOverview, SessionState } from "../shared/protocol.ts";

// Never click next-action unmocked: it starts a session on the shared server.
async function courses(page: Page, mutate: (demo: CourseOverview) => void) {
  await page.route("**/api/courses", async (route) => {
    const res = await route.fetch();
    const list: CourseOverview[] = await res.json();
    const demo = list.find((c) => c.slug === "demo")!;
    mutate(demo);
    await route.fulfill({ response: res, json: list });
  });
}

async function ankiCourse(page: Page, due: number) {
  await page.route(
    (u) => u.pathname === "/api/anki" && u.searchParams.get("course") === "demo",
    (r) => r.fulfill({ json: { online: true, due, learning: 0, newCards: 0, total: 20, deck: "Proxi::Demo", deckExists: true } }),
  );
}

async function ankiGlobal(page: Page, due: number, learning: number) {
  await page.route(
    (u) => u.pathname === "/api/anki" && !u.searchParams.has("course"),
    (r) => r.fulfill({ json: { online: true, due, learning, newCards: 0, total: 9, byCourse: {} } }),
  );
}

async function ankiOffline(page: Page) {
  await page.route(
    (u) => u.pathname === "/api/anki",
    (r) => r.fulfill({ json: { online: false } }),
  );
}

async function captureSessions(page: Page) {
  const holder: { body?: unknown } = {};
  await page.route("**/api/sessions", (route) => {
    const method = route.request().method();
    if (method === "POST") {
      holder.body = route.request().postDataJSON();
      return route.fulfill({ json: { id: "e2e-fake" } });
    }
    if (method === "GET") return route.fulfill({ json: [] });
    return route.fallback();
  });
  return holder;
}

async function mockLesson(page: Page, metadata: { title: string; lessonNumber: number; topic: string; slug: string }) {
  await page.route(/\/api\/lesson\?path=/, (route) => route.fulfill({ json: { metadata, nodes: [] } }));
  await page.route(/\/api\/doc\?path=/, (route) => route.fulfill({ json: { html: "<p>corpo della lezione</p>" } }));
}

async function mockSintesi(page: Page) {
  await page.route(/\/api\/reference\?path=/, (route) =>
    route.fulfill({
      json: {
        title: "Vettori",
        slug: "vettori",
        nodes: [
          { nodeId: "n1", number: 1, title: "Primo", tier: "axiom", summary: "uno" },
          { nodeId: "n2", number: 2, title: "Secondo", tier: "derivation", summary: "due" },
        ],
        formulas: [{ math: "a+b", sourceNode: "n1" }],
        misconceptions: [],
      },
    }),
  );
}

function finishState(lessonPath: string): SessionState {
  return {
    id: "e2e-finish",
    config: {
      kind: "teach",
      course: "demo",
      target: { mode: "existing", lessonPath: "courses/demo/lessons/01-il-primo-passo.html" },
    },
    title: "Fine lezione",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:01Z",
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 1 },
    pendingRequestId: null,
    plan: null,
    exercises: [],
    items: [
      {
        id: "f1",
        at: "2026-01-01T00:00:00Z",
        kind: "finish",
        result: { lessonPath, recordPath: "x", notesUpdated: false },
      },
    ],
  };
}

async function mockSession(page: Page, state: SessionState) {
  await page.route(`**/api/sessions/${state.id}`, (route) => route.fulfill({ json: state }));
  await page.addInitScript((snapshot: SessionState) => {
    const w = window as unknown as {
      __e2eSessions?: Record<string, SessionState>;
      __e2eEsInstalled?: boolean;
    };
    w.__e2eSessions ??= {};
    w.__e2eSessions[snapshot.id] = snapshot;
    if (w.__e2eEsInstalled) return;
    w.__e2eEsInstalled = true;
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends EventTarget {
      readonly url: string;
      readonly withCredentials: boolean;
      readonly readyState = 1;
      readonly CONNECTING = 0;
      readonly OPEN = 1;
      readonly CLOSED = 2;
      onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
      onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
      onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
      private inner: EventSource | null = null;
      constructor(url: string | URL, init?: EventSourceInit) {
        super();
        const s = String(url);
        this.url = s;
        this.withCredentials = Boolean(init?.withCredentials);
        const match = /\/api\/sessions\/([^/]+)\/events$/.exec(s);
        const snap = match ? w.__e2eSessions?.[decodeURIComponent(match[1])] : undefined;
        if (!snap) {
          this.inner = new NativeEventSource(url, init);
          this.inner.onopen = (ev) => this.onopen?.call(this as unknown as EventSource, ev);
          this.inner.onmessage = (ev) => this.onmessage?.call(this as unknown as EventSource, ev);
          this.inner.onerror = (ev) => this.onerror?.call(this as unknown as EventSource, ev);
          return;
        }
        queueMicrotask(() => {
          const ev = new MessageEvent("message", { data: JSON.stringify({ type: "snapshot", state: snap }) });
          this.onmessage?.call(this as unknown as EventSource, ev);
          this.dispatchEvent(ev);
        });
      }
      close() {
        this.inner?.close();
      }
    } as unknown as typeof EventSource;
  }, state);
}

async function mockExerciseWorkspace(page: Page) {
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
}

async function mockExerciseRun(
  page: Page,
  { ok, passed, failed, failures }: { ok: boolean; passed: number; failed: number; failures: { name: string; message: string }[] },
) {
  const tests = [
    { name: "a", status: "passed" as const },
    { name: "b", status: ok ? ("passed" as const) : ("failed" as const) },
  ];
  await page.route("**/api/exercises/run", (route) =>
    route.fulfill({ json: { ok, passed, failed, total: 2, failures, tests, durationMs: 1200, at: "2026-01-01T00:00:00Z" } }),
  );
}

test("AC1 lesson end shows the course step and starts the same session", async ({ page }) => {
  await courses(page, (demo) => {
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
  });
  await ankiCourse(page, 0);
  const holder = await captureSessions(page);
  await mockLesson(page, { title: "Il primo passo", lessonNumber: 1, topic: "Demo", slug: "il-primo-passo" });

  await page.goto("/#/l/courses%2Fdemo%2Flessons%2F01-il-primo-passo.html");
  await expect(page.getByText("corpo della lezione")).toBeVisible();

  const next = page.getByTestId("next-action");
  await expect(next).toHaveText(/^Continua · Il primo passo/);
  expect(
    await page.evaluate(() => {
      const body = [...document.querySelectorAll("p")].find((el) => el.textContent?.includes("corpo della lezione"))!;
      const step = document.querySelector("[data-testid=next-action]")!;
      return !!(body.compareDocumentPosition(step) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
  ).toBe(true);

  await next.click();
  await expect.poll(() => holder.body).toMatchObject({
    kind: "teach",
    course: "demo",
    target: { mode: "existing", lessonPath: "courses/demo/lessons/01-il-primo-passo.html" },
  });
  await expect(page).toHaveURL(/#\/s\/e2e-fake$/);
});

test("AC1 Sintesi end shows the course step; Ripasso primary posts the course review", async ({ page }) => {
  await courses(page, (demo) => {
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
  });
  await ankiCourse(page, 12);
  let reviewBody: unknown;
  await page.route("**/api/anki/review", (route) => {
    reviewBody = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await mockSintesi(page);

  await page.goto("/#/r/courses%2Fdemo%2Freference%2Fsintesi.html");
  await expect(page.getByTestId("next-action")).toHaveText(/^Ripasso · 12 card/);
  await expect(page.getByTestId("alt-action")).toHaveText("oppure Continua · Il primo passo");

  await page.getByTestId("next-action").click();
  await expect.poll(() => reviewBody).toEqual({ course: "demo" });
  await expect(page.getByRole("status").filter({ hasText: "Ripasso aperto in Anki." })).toBeVisible();
});

test("AC2 passed exercise shows the course step, failing run shows none", async ({ page }) => {
  // Mock the course explicitly: earlier specs (breadcrumb, layout) run real teach sessions on the shared
  // fixture server, which leaves lesson 1 in progress there.
  await courses(page, (demo) => {
    demo.lessons = demo.lessons.map((l) => ({ ...l, lessonPath: undefined, inProgress: false }));
  });
  await ankiOffline(page);
  await mockExerciseWorkspace(page);
  await mockExerciseRun(page, { ok: false, passed: 1, failed: 1, failures: [{ name: "b", message: "x" }] });

  await page.goto("/#/e/demo/01-combinazioni-lineari");
  await page.locator("header.topbar").getByRole("button", { name: "Esegui test" }).click();
  await expect(page.getByTestId("results")).toBeVisible();
  await expect(page.getByTestId("next-action")).toHaveCount(0);
  await expect(page.getByText("Torna alla sessione")).toHaveCount(0);

  await mockExerciseRun(page, { ok: true, passed: 2, failed: 0, failures: [] });
  await page.locator("header.topbar").getByRole("button", { name: "Esegui test" }).click();
  const consoleNext = page.getByTestId("console").getByTestId("next-action");
  await expect(consoleNext).toBeVisible();
  await expect(consoleNext).toHaveText(/^Inizia la lezione 1 · Il primo passo/);
});

test("AC2 passed exercise from a session links back to it", async ({ page }) => {
  await ankiOffline(page);
  await mockExerciseWorkspace(page);
  await mockExerciseRun(page, { ok: true, passed: 2, failed: 0, failures: [] });

  await page.goto("/#/e/demo/01-combinazioni-lineari?s=e2e-s1");
  await page.locator("header.topbar").getByRole("button", { name: "Esegui test" }).click();
  const back = page.getByRole("link", { name: "Torna alla sessione" });
  await expect(back).toBeVisible();
  await expect(back).toHaveAttribute("href", "#/s/e2e-s1");
  await expect(page.getByTestId("next-action")).toHaveCount(0);
});

test("AC3 FinishCard shows the next lesson even while the course still reports the finished one in progress", async ({ page }) => {
  await courses(page, (demo) => {
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
  });
  await ankiCourse(page, 0);
  await mockSession(page, finishState("courses/demo/lessons/01-il-primo-passo.html"));

  await page.goto("/#/s/e2e-finish");
  await expect(page.getByText("Lezione conclusa")).toBeVisible();
  const next = page.getByTestId("next-action");
  await expect(next).toHaveText(/^Inizia la lezione 2 · Il secondo passo/);
  await expect(next).not.toContainText("Il primo passo");

  await courses(page, () => {});
  await mockSession(page, finishState("courses/demo/lessons/0001-il-primo-passo.html"));
  await page.reload();
  await expect(page.getByText("Lezione conclusa")).toBeVisible();
  await expect(next).toHaveText(/^Inizia la lezione 2 · Il secondo passo/);
  await expect(next).not.toContainText("Il primo passo");
});

test("AC4 lezione singola shows whole-deck Ripasso and posts no course", async ({ page }) => {
  await ankiGlobal(page, 3, 1);
  let reviewBody: unknown;
  await page.route("**/api/anki/review", (route) => {
    reviewBody = route.request().postDataJSON();
    return route.fulfill({ json: { ok: true } });
  });
  await mockLesson(page, { title: "Entropia di Shannon", lessonNumber: 2, topic: "lezioni-singole", slug: "entropia" });

  await page.goto("/#/l/courses%2Flezioni-singole%2Flessons%2F0002-entropia.html");
  await expect(page.getByTestId("next-action")).toHaveText(/^Ripasso · 4 card/);

  await page.getByTestId("next-action").click();
  await expect.poll(() => reviewBody).toEqual({});
  await expect(page.getByRole("status").filter({ hasText: "Ripasso aperto in Anki." })).toBeVisible();

  await ankiGlobal(page, 0, 0);
  let res = page.waitForResponse((x) => new URL(x.url()).pathname === "/api/anki");
  await page.reload();
  await res;
  await expect(page.getByText("corpo della lezione")).toBeVisible();
  await expect(page.getByTestId("next-action")).toHaveCount(0);

  await ankiOffline(page);
  res = page.waitForResponse((x) => new URL(x.url()).pathname === "/api/anki");
  await page.reload();
  await res;
  await expect(page.getByText("corpo della lezione")).toBeVisible();
  await expect(page.getByTestId("next-action")).toHaveCount(0);
});

test("AC2/AC4 (#98): lesson end offers the guide beside Ripasso and Indietro returns to the lesson", async ({ page }) => {
  await courses(page, (demo) => {
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
  });
  await ankiCourse(page, 3);
  await mockLesson(page, { title: "Il primo passo", lessonNumber: 1, topic: "Demo", slug: "il-primo-passo" });

  await page.goto("/#/l/courses%2Fdemo%2Flessons%2F01-il-primo-passo.html");
  await expect(page.getByText("corpo della lezione")).toBeVisible();
  await expect(page.getByTestId("alt-action")).toHaveText("oppure Ripasso · 3 card");

  const link = page.getByTestId("anki-guide-link");
  await expect(link).toBeVisible();
  await link.click();

  await expect(page).toHaveURL(/#\/guida-anki$/);
  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /ritenzione desiderata/i })).toBeVisible();

  await page.getByRole("button", { name: "Indietro", exact: true }).click();
  await expect(page).toHaveURL(/#\/l\/courses%2Fdemo%2Flessons%2F01-il-primo-passo\.html$/);
  await expect(page.getByText("corpo della lezione")).toBeVisible();
});

test("AC2 (#98): lesson end without Ripasso shows no guide link", async ({ page }) => {
  await courses(page, (demo) => {
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
  });
  await ankiCourse(page, 0);
  await mockLesson(page, { title: "Il primo passo", lessonNumber: 1, topic: "Demo", slug: "il-primo-passo" });

  await page.goto("/#/l/courses%2Fdemo%2Flessons%2F01-il-primo-passo.html");
  await expect(page.getByTestId("next-action")).toHaveText(/^Continua · Il primo passo/);
  await expect(page.getByTestId("action-subtext")).toContainText("Niente da ripassare ora");
  await expect(page.getByTestId("anki-guide-link")).toHaveCount(0);
});

test("AC2 (#98): lezione singola whole-deck Ripasso has the guide link", async ({ page }) => {
  await ankiGlobal(page, 3, 1);
  await mockLesson(page, { title: "Entropia di Shannon", lessonNumber: 2, topic: "lezioni-singole", slug: "entropia" });

  await page.goto("/#/l/courses%2Flezioni-singole%2Flessons%2F0002-entropia.html");
  await expect(page.getByTestId("next-action")).toHaveText(/^Ripasso · 4 card/);

  const link = page.getByTestId("anki-guide-link");
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute("href", "#/guida-anki");
  await link.click();

  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();
});

test("AC1/AC4 (#98): course page link opens the guide; Indietro and browser Back return to the course", async ({ page }) => {
  await courses(page, (demo) => {
    demo.lessons[0] = { ...demo.lessons[0], lessonPath: "courses/demo/lessons/01-il-primo-passo.html", inProgress: true };
  });
  await ankiCourse(page, 12);

  await page.goto("/#/c/demo");
  await page.getByTestId("anki-guide-link").click();
  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();

  await page.getByRole("button", { name: "Indietro", exact: true }).click();
  await expect(page).toHaveURL(/#\/c\/demo$/);
  await expect(page.getByTestId("next-action")).toHaveText(/^Ripasso · 12 card/);

  await page.getByTestId("anki-guide-link").click();
  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();

  await page.goBack();
  await expect(page).toHaveURL(/#\/c\/demo$/);
});
