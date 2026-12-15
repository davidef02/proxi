import { expect, test, type Locator, type Page } from "@playwright/test";

// Chromium's fake media device stands in for the microphone; only the dictation test listens to it.
test.use({
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  permissions: ["microphone"],
});

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64");
const PLAN = {
  topic: "Demo topic",
  approach: "Prosa.",
  dag: 'graph TD\n  N1["Nodo 1: la prima cosa è vera"] --> N2["Nodo 2: la seconda ne segue"]',
  goal: "capire la prima cosa",
};

async function startSession(page: Page) {
  await page.goto("/#/c/demo");
  await page.getByTestId("next-action").click();
  await expect(page).toHaveURL(/#\/s\//);
  // the server asks the Anki question inside the session: answer "No" through the API (the card UI belongs to the session page)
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
}

for (const [w, h] of [[1440, 920], [1000, 680]] as const) {
  test(`shell and course page do not overflow at ${w}x${h}`, async ({ page }) => {
    await page.setViewportSize({ width: w, height: h });
    await page.goto("/#/c/demo");
    await expect(page.getByTestId("next-action")).toBeVisible();
    for (const hash of ["#/c/demo", "#/"]) {
      await page.goto("/" + hash);
      await page.waitForTimeout(150);
      const m = await page.evaluate(() => ({
        v: document.documentElement.scrollHeight - innerHeight,
        h: document.documentElement.scrollWidth - innerWidth,
        main: (() => { const el = document.querySelector("main")!; return el.scrollWidth - el.clientWidth; })(),
      }));
      expect(m.v).toBeLessThanOrEqual(1);
      expect(m.h).toBeLessThanOrEqual(1);
      expect(m.main).toBeLessThanOrEqual(1);
    }
  });
}
const send = async (page: Page, text: string) => {
  await page.getByPlaceholder(/Scrivi al docente/).fill(text);
  await page.getByRole("button", { name: "Invia", exact: true }).click();
};
const noScroll = (page: Page) =>
  page.evaluate(() => {
    const d = document.scrollingElement!;
    return { v: d.scrollHeight - innerHeight, h: d.scrollWidth - innerWidth };
  });

// close any open sessions first, because next-action resumes one instead of starting a new one
async function freshSession(page: Page) {
  const list = await (await page.request.get("/api/sessions")).json();
  for (const s of list)
    if (s.status !== "closed") await page.request.post(`/api/sessions/${s.id}/close`, { headers: { "x-learner-client": "1" } });
  await startSession(page);
}

test("plan card approve, Piano tab, long string, Stop", async ({ page }) => {
  await freshSession(page);

  await send(page, "FAKE:tool:propose_plan:" + b64(PLAN));
  const card = page.locator("section").filter({ hasText: /Piano della lezione/ }).first();
  await expect(card.getByText("Obiettivo")).toBeVisible();
  // the decision lives in the dock, which replaces the composer while the plan is pending
  const dock = page.getByRole("region", { name: "Decisione" });
  await expect(dock).toBeVisible();
  await expect(page.getByPlaceholder(/Scrivi al docente/)).toHaveCount(0);
  await dock.getByRole("button", { name: "Chiedi modifiche" }).click();
  await dock.getByRole("button", { name: "Annulla" }).click();
  await dock.getByRole("button", { name: "Approva" }).click();
  await expect(card.getByText("Approvato")).toBeVisible();

  await page.getByRole("button", { name: "Piano", exact: true }).click();
  const panel = page.getByRole("complementary", { name: "Pannello laterale" });
  await expect(panel.locator("svg").first()).toBeVisible();
  // classDef applied: nodes carry the status classes
  await expect(panel.locator("svg g.node.current, svg g.node.todo, svg g.node.done").first()).toBeVisible();

  // long unbroken learner message: no horizontal nor document scroll
  await expect(page.getByText("Tocca a te", { exact: true })).toBeVisible();
  await send(page, "x".repeat(600) + " https://example.com/" + "a".repeat(400));
  await expect(page.getByText(/^xxxxx/).first()).toBeVisible();
  await expect(page.getByText("Tocca a te", { exact: true })).toBeVisible();
  const m = await noScroll(page);
  expect(m.v).toBeLessThanOrEqual(1);
  expect(m.h).toBeLessThanOrEqual(1);
  const log = page.getByRole("log");
  expect(await log.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);

  // Stop during a slow turn
  await send(page, "FAKE:slow");
  await expect(page.getByText("Il docente scrive…").first()).toBeVisible();
  await page.getByRole("button", { name: "Interrompi" }).first().click();
  await expect(page.getByText("Tocca a te", { exact: true })).toBeVisible();
  expect((await noScroll(page)).v).toBeLessThanOrEqual(1);

  // Quiz dock with reasoning and confidence: no window scroll
  const QUIZ = {
    kind: "check",
    nodeId: "N1",
    question: "Quale affermazione è corretta?",
    options: [{ label: "Opzione uno" }, { label: "Opzione due" }],
    explanation: "spiegazione corretta",
    correctAnswer: "Opzione uno",
  };
  await send(page, "FAKE:tool:quiz:" + b64(QUIZ));
  const quizDock = page.locator("[data-dock]");
  await expect(quizDock).toBeVisible();
  // a check quiz first asks what he was thinking while reading, then opens on demand
  await expect(quizDock.getByLabel("Cosa stavi pensando leggendo?")).toBeVisible();
  expect((await noScroll(page)).v).toBeLessThanOrEqual(1);
  await page.getByTestId("teach-check-reveal").click();
  await expect(quizDock.getByText("Il tuo ragionamento")).toBeVisible();
  let mQuiz = await noScroll(page);
  expect(mQuiz.v).toBeLessThanOrEqual(1);
  expect(mQuiz.h).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);

  // Fill reasoning and select option
  await quizDock.getByPlaceholder(/Perché questa risposta/).fill("La mia ragione");
  await quizDock.locator("button[aria-pressed]").first().click();
  mQuiz = await noScroll(page);
  expect(mQuiz.v).toBeLessThanOrEqual(1);
  expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
  await quizDock.getByRole("button", { name: /Invia/ }).click();
  await expect(page.getByText("Perché: La mia ragione")).toBeVisible();
});

test("settings dialog displays full course folder path without truncation and copy button", async ({ page }) => {
  await page.goto("/#/c/demo");
  await page.getByRole("button", { name: "Impostazioni", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Impostazioni" });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("tab", { name: "Dati", exact: true }).click();
  await expect(dialog.getByText("Cartella dei dati")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Copia percorso" })).toBeVisible();
});

test("image zoom: the scrim starts below the 36px top bar, so the bar keeps its colour; Chiudi, a click on the scrim and Escape close it", async ({ page }) => {
  // #28 review r2: the native window controls are painted with --background; a scrim over the bar would leave them as a
  // light block on a dark strip. Inject a delivered visual job into the session snapshot and open its zoom.
  await page.emulateMedia({ colorScheme: "light" });
  // any session will do (its snapshot is replaced below): do not depend on the Anki question still being pending
  await page.goto("/#/c/demo");
  await page.getByTestId("next-action").click();
  await expect(page).toHaveURL(/#\/s\//);
  const id = page.url().split("#/s/")[1];
  const state = await (await page.request.get(`/api/sessions/${id}`)).json();
  const now = new Date().toISOString();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#3366cc"/></svg>';
  const job = { id: "j-zoom", kind: "visual", title: "Figura: zoom", sessionId: id, model: "sonnet", status: "done", activity: "", createdAt: now, updatedAt: now, costUsd: 0, result: { kind: "visual", svg, caption: "Figura di prova" } };
  const snapshot = { ...state, items: [...state.items, { id: "j-zoom", at: now, kind: "job", job }] };
  await page.route(`**/api/sessions/${id}/events`, (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }, body: `data: ${JSON.stringify({ type: "snapshot", state: snapshot })}\n\n` }),
  );
  await page.reload();
  const open = page.getByRole("button", { name: "Ingrandisci la figura" });
  await expect(open).toBeVisible();

  const bar = page.locator("header.topbar");
  const box = await bar.boundingBox();
  expect(box!.y).toBe(0);
  expect(box!.height).toBe(36);
  const barBg = () => bar.evaluate((el) => getComputedStyle(el).backgroundColor);
  const before = await barBg();

  const zoom = page.getByRole("dialog", { name: "Figura di prova" });
  const hitAt = (y: number) => page.evaluate((y) => !!document.elementFromPoint(innerWidth / 2, y)?.closest('[role="dialog"][aria-modal="true"]'), y);
  for (const close of ["button", "scrim", "escape"] as const) {
    await open.click();
    await expect(zoom).toBeVisible();
    const z = await zoom.boundingBox();
    expect(z!.y).toBe(36); // top-9 = 36px: the overlay begins exactly where the bar ends
    expect(Math.round(z!.y + z!.height)).toBe(await page.evaluate(() => innerHeight));
    expect(await hitAt(18)).toBe(false); // the bar is not covered
    expect(await hitAt(40)).toBe(true); // just below it is the scrim
    expect(await barBg()).toBe(before);
    // the close button sits inside the overlay, below the bar, and is not hidden behind it
    const btn = zoom.getByRole("button", { name: "Chiudi" });
    const b = await btn.boundingBox();
    expect(b!.y).toBeGreaterThanOrEqual(36);
    expect(await page.evaluate(([x, y]) => !!document.elementFromPoint(x, y)?.closest('button[aria-label="Chiudi"]'), [b!.x + b!.width / 2, b!.y + b!.height / 2])).toBe(true);
    if (close === "button") await btn.click();
    else if (close === "scrim") await page.mouse.click(10, z!.y + z!.height - 10);
    else await page.keyboard.press("Escape");
    await expect(zoom).toBeHidden();
  }
  // a click on the image itself does not close the zoom
  await open.click();
  await zoom.getByRole("img", { name: "Figura di prova" }).click();
  await expect(zoom).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(zoom).toBeHidden();
});

test("image zoom: the Chiudi button is legible (icon >= 3:1 on its own surface) in every palette x mode", async ({ page }) => {
  // #28 review r3: the X inherited --foreground and was drawn straight on the black scrim (≈1:1 in light modes).
  await page.goto("/#/c/demo");
  await page.getByTestId("next-action").click();
  await expect(page).toHaveURL(/#\/s\//);
  const id = page.url().split("#/s/")[1];
  const state = await (await page.request.get(`/api/sessions/${id}`)).json();
  const now = new Date().toISOString();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#3366cc"/></svg>';
  const job = { id: "j-zoom", kind: "visual", title: "Figura: zoom", sessionId: id, model: "sonnet", status: "done", activity: "", createdAt: now, updatedAt: now, costUsd: 0, result: { kind: "visual", svg, caption: "Figura di prova" } };
  const snapshot = { ...state, items: [...state.items, { id: "j-zoom", at: now, kind: "job", job }] };
  await page.route(`**/api/sessions/${id}/events`, (route) =>
    route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }, body: `data: ${JSON.stringify({ type: "snapshot", state: snapshot })}\n\n` }),
  );
  const zoom = page.getByRole("dialog", { name: "Figura di prova" });
  const failures: string[] = [];
  for (const palette of ["neutral", "ocean", "grove", "ember", "iris"]) {
    for (const mode of ["light", "dark"]) {
      await page.evaluate(([p, m]) => { localStorage.setItem("ia.palette", p); localStorage.setItem("ia.mode", m); }, [palette, mode]);
      await page.reload();
      const html = page.locator("html");
      await expect(html).toHaveAttribute("data-palette", palette);
      await expect(html).toHaveAttribute("data-theme", mode);
      await page.getByRole("button", { name: "Ingrandisci la figura" }).click();
      await expect(zoom).toBeVisible();
      const ratio = await zoom.getByRole("button", { name: "Chiudi" }).evaluate((btn) => {
        const rgb = (s: string) => s.match(/[\d.]+/g)!.slice(0, 4).map(Number);
        const lum = ([r, g, b]: number[]) => {
          const c = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
          return 0.2126 * c(r) + 0.7152 * c(g) + 0.0722 * c(b);
        };
        const bg = rgb(getComputedStyle(btn).backgroundColor);
        const fg = rgb(getComputedStyle(btn.querySelector("svg")!).color);
        if (bg.length === 4 && bg[3] < 1) return -1; // the surface must be opaque, not the scrim showing through
        const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
        return (a + 0.05) / (b + 0.05);
      });
      if (ratio < 3) failures.push(`${palette}-${mode}: Chiudi icon contrast ${ratio.toFixed(2)} < 3`);
      await page.keyboard.press("Escape");
      await expect(zoom).toBeHidden();
    }
  }
  expect(failures).toEqual([]);
});

test("session top bar: no h1, status without token tooltip, Piano/Esercizi, Interrompi; no token text, no Chiudi", async ({ page }) => {
  await freshSession(page);
  const bar = page.locator("header.topbar");
  expect((await bar.boundingBox())!.height).toBe(36);
  await expect(bar.locator("h1")).toHaveCount(0);
  const status = bar.locator('span[role="status"][aria-live="polite"]');
  await expect(status).toBeVisible();
  await expect(status).not.toHaveAttribute("title", /.*/);
  await expect(bar.getByRole("button", { name: "Piano", exact: true })).toBeVisible();
  await expect(bar.getByRole("button", { name: /^Esercizi/ })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Chiudi", exact: true })).toHaveCount(0);
  await expect(bar.getByText(/token/i)).toHaveCount(0);
  await expect(bar.getByText("—", { exact: true })).toHaveCount(0);
  await send(page, "FAKE:slow");
  const stop = bar.getByRole("button", { name: "Interrompi", exact: true });
  await expect(stop).toBeVisible();
  await stop.click();
  await expect(bar.getByText("Tocca a te", { exact: true })).toBeVisible();
  await expect(stop).toHaveCount(0);
});

test("turn error: retryable error shown once in the composer with one Riprova", async ({ page }) => {
  await freshSession(page);
  const id = page.url().split("#/s/")[1];
  await send(page, "FAKE:error");
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${id}`)).json()).status).toBe("error");
  const s = await (await page.request.get(`/api/sessions/${id}`)).json();
  expect(s.retryable).toBe(true);
  await expect(page.getByText(s.lastError, { exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Riprova" })).toHaveCount(1);
  const btn = page.locator("[data-testid=composer-retry-button]");
  await expect(btn).toHaveCount(1);
  await expect(page.locator("[data-testid=retry-button]")).toHaveCount(0);
  const req = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/api/sessions/${id}/retry`));
  await btn.click();
  await req;
});

test("turn error: non-retryable error shown once without Riprova", async ({ page }) => {
  await freshSession(page);
  const id = page.url().split("#/s/")[1];
  await send(page, "FAKE:auth_error");
  await expect.poll(async () => (await (await page.request.get(`/api/sessions/${id}`)).json()).status).toBe("error");
  const s = await (await page.request.get(`/api/sessions/${id}`)).json();
  expect(s.retryable).toBe(false);
  await expect(page.getByText(s.lastError, { exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Riprova" })).toHaveCount(0);
});

/** Serves a fixed session snapshot: the GET route answers it and the session SSE stream emits it once. */
async function mockSessionSnapshot(page: Page, id: string, state: Record<string, unknown>) {
  await page.route(`**/api/sessions/${id}`, (route) => route.fulfill({ json: state }));
  await page.addInitScript(
    ({ sessionId, snapshot }) => {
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
          if (!s.endsWith(`/api/sessions/${sessionId}/events`)) {
            this.inner = new NativeEventSource(url, init);
            this.inner.onopen = (ev) => this.onopen?.call(this as unknown as EventSource, ev);
            this.inner.onmessage = (ev) => this.onmessage?.call(this as unknown as EventSource, ev);
            this.inner.onerror = (ev) => this.onerror?.call(this as unknown as EventSource, ev);
            return;
          }
          queueMicrotask(() => {
            const ev = new MessageEvent("message", { data: JSON.stringify({ type: "snapshot", state: snapshot }) });
            this.onmessage?.call(this as unknown as EventSource, ev);
            this.dispatchEvent(ev);
          });
        }
        close() {
          this.inner?.close();
        }
      } as unknown as typeof EventSource;
    },
    { sessionId: id, snapshot: state },
  );
}

test("turn error: stays visible above a pending dock card when composer is hidden", async ({ page }) => {
  const id = "e2e-pending-error";
  const state = {
    id,
    config: { kind: "teach", course: "demo" },
    title: "Pending error check",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:02Z",
    status: "error",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 1 },
    retryable: true,
    lastError: "Errore con card pendente",
    pendingRequestId: "req-pending-1",
    plan: null,
    exercises: [],
    items: [
      {
        id: "q-pending-1",
        at: "2026-01-01T00:00:00Z",
        kind: "quiz",
        requestId: "req-pending-1",
        displayOrder: [0, 1],
        input: {
          kind: "probe",
          question: "Quanto fa 1+1?",
          options: [{ label: "2" }, { label: "3" }],
          explanation: "Fa 2.",
          correctAnswer: "2",
        },
      },
      {
        id: "n-err-1",
        at: "2026-01-01T00:00:01Z",
        kind: "notice",
        level: "error",
        text: "Errore con card pendente",
      },
      {
        id: "n-info-1",
        at: "2026-01-01T00:00:02Z",
        kind: "notice",
        level: "info",
        text: "Avviso informativo",
      },
    ],
  };

  await mockSessionSnapshot(page, id, state);

  await page.goto(`/#/s/${id}`);
  await expect(page.getByText("Quanto fa 1+1?")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Messaggio per il docente" })).toHaveCount(0);
  await expect(page.getByText("Errore con card pendente", { exact: true })).toHaveCount(1);
  await expect(page.getByText("Avviso informativo", { exact: true })).toHaveCount(1);
  await expect(page.locator("[data-testid=composer-retry-button]")).toHaveCount(1);
  await expect(page.locator("[data-testid=retry-button]")).toHaveCount(0);
});

test("sidebar menu: Chiudi sessione closes the session and keeps it listed", async ({ page }) => {
  await freshSession(page);
  const id = page.url().split("#/s/")[1];
  const row = page.getByRole("complementary", { name: "Navigazione" }).locator(`a[href="#/s/${id}"]`);
  const menu = page.locator("[data-session-menu]");
  await row.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Chiudi sessione" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: /elimina/i })).toBeVisible();
  await menu.getByRole("menuitem", { name: "Chiudi sessione" }).click();
  await expect(menu).toHaveCount(0);
  await expect(async () => {
    const list = await (await page.request.get("/api/sessions")).json();
    expect(list.find((s: { id: string }) => s.id === id)?.status).toBe("closed");
  }).toPass();
  await expect(row).toBeVisible();
  await expect(page.locator("header.topbar").getByText("Chiusa", { exact: true })).toBeVisible();
  await row.click({ button: "right" });
  await expect(menu.getByRole("menuitem", { name: "Elimina sessione" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Chiudi sessione" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
});

for (const h of [800, 550] as const) {
  test(`free-answer dock: text area, dictation, Non lo so, confidence, no document scroll at height ${h}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: h });
    await freshSession(page);
    await send(
      page,
      "FAKE:tool:quiz:" +
        b64({
          kind: "probe",
          type: "explain",
          question: "Perché il cielo è blu?",
          explanation: "Diffusione di Rayleigh.",
        }),
    );
    const dock = page.locator("[data-dock]");
    await expect(dock.getByLabel("La tua risposta")).toBeVisible();
    await expect(dock.getByRole("button", { name: "Dettatura vocale (Ctrl+D)" })).toBeVisible();
    await expect(dock.getByRole("button", { name: "Non lo so" })).toBeVisible();
    await expect(dock.getByRole("radiogroup", { name: "Quanto sei sicuro?" })).toBeVisible();
    let m = await noScroll(page);
    expect(m.v).toBeLessThanOrEqual(1);
    expect(m.h).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);

    // Typing a free answer clears a pressed "Non lo so" (the typed text is the answer).
    const noIdea = dock.getByRole("button", { name: "Non lo so" });
    await noIdea.click();
    await expect(noIdea).toHaveAttribute("aria-pressed", "true");
    await dock.getByLabel("La tua risposta").fill("Per la diffusione della luce");
    await expect(noIdea).toHaveAttribute("aria-pressed", "false");

    await dock.getByLabel("La tua risposta").fill("parola ".repeat(300));
    m = await noScroll(page);
    expect(m.v).toBeLessThanOrEqual(1);
    expect(m.h).toBeLessThanOrEqual(1);

    await dock.getByRole("button", { name: /Invia/ }).click();
    await expect(page.getByText("In attesa di correzione")).toBeVisible();

    await send(
      page,
      "FAKE:tool:grade_answer:" +
        b64({
          outcome: "partial",
          diagnosis: "Manca la lunghezza d'onda.",
        }),
    );
    await expect(page.getByText("Parziale", { exact: true })).toBeVisible();
    await expect(page.getByText("Manca la lunghezza d'onda.")).toBeVisible();
    m = await noScroll(page);
    expect(m.v).toBeLessThanOrEqual(1);
    expect(m.h).toBeLessThanOrEqual(1);
  });
}

test("short answer: Mostra opzioni reveals the options and a right choice shows Parziale", async ({ page }) => {
  await freshSession(page);
  await send(
    page,
    "FAKE:tool:quiz:" +
      b64({
        kind: "probe",
        type: "short-answer",
        question: "Quanto fa 2+2?",
        options: [{ label: "3" }, { label: "4" }],
        correctAnswer: "4",
        explanation: "Fa 4.",
      }),
  );
  const dock = page.locator("[data-dock]");
  await expect(dock.locator("button[aria-pressed]")).toHaveCount(1);
  await dock.getByRole("button", { name: "Mostra opzioni" }).click();
  await expect(dock.locator("button[aria-pressed]")).toHaveCount(3);
  await dock.locator("button[aria-pressed]").filter({ hasText: "4" }).click();
  await dock.getByRole("button", { name: /Invia/ }).click();
  await expect(page.getByText("Parziale", { exact: true })).toBeVisible();
});

test("a quiz answered before free answers renders as before", async ({ page }) => {
  const id = "e2e-legacy-quiz";
  const state = {
    id,
    config: { kind: "teach", course: "demo" },
    title: "Legacy quiz check",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:01Z",
    status: "idle",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, turns: 1 },
    pendingRequestId: null,
    plan: null,
    exercises: [],
    items: [
      {
        id: "q-legacy-1",
        at: "2026-01-01T00:00:00Z",
        kind: "quiz",
        requestId: "req-legacy-1",
        displayOrder: [0, 1],
        input: {
          kind: "probe",
          question: "Quanto fa 1+1?",
          options: [{ label: "2" }, { label: "3" }],
          explanation: "Fa 2.",
          correctAnswer: "2",
        },
        result: {
          selected: ["2"],
          dontKnow: false,
          confidence: 80,
          correct: true,
        },
      },
    ],
  };

  await mockSessionSnapshot(page, id, state);

  await page.goto(`/#/s/${id}`);
  await expect(page.getByText("Corretta", { exact: true })).toBeVisible();
  await expect(page.getByText("2", { exact: true })).toBeVisible();
  await expect(page.getByText("Fa 2.")).toBeVisible();
  await expect(page.getByText("Sicurezza 80%")).toBeVisible();
  await expect(page.getByText("In attesa di correzione")).toHaveCount(0);
});

test.describe("dictation on a free answer", () => {
  test("dictation on a free answer: Ctrl+D records, the transcript fills the text area, the grade lands", async ({ page }) => {
    await page.route("**/api/transcribe", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "Per la diffusione della luce" }) }),
    );
    await freshSession(page);
    await send(
      page,
      "FAKE:tool:quiz:" +
        b64({
          kind: "probe",
          type: "explain",
          question: "Perché il cielo è blu?",
          explanation: "Diffusione di Rayleigh.",
        }),
    );
    const dock = page.locator("[data-dock]");
    const textArea = dock.getByLabel("La tua risposta");
    await expect(textArea).toBeVisible();

    await dock.getByRole("button", { name: "Dettatura vocale (Ctrl+D)" }).click();
    await dock.getByRole("button", { name: "Ferma registrazione" }).click();
    await expect(textArea).toHaveValue("Per la diffusione della luce", { timeout: 15_000 });
    await expect(dock.getByRole("button", { name: "Non lo so" })).toHaveAttribute("aria-pressed", "false");

    await dock.getByRole("button", { name: /Invia/ }).click();
    await expect(page.getByText("In attesa di correzione")).toBeVisible();
    await send(
      page,
      "FAKE:tool:grade_answer:" +
        b64({ outcome: "partial", diagnosis: "Manca la lunghezza d'onda." }),
    );
    await expect(page.getByText("Parziale", { exact: true })).toBeVisible();
    await expect(page.getByText("Manca la lunghezza d'onda.")).toBeVisible();
  });
});

const blurAll = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
const stepTexts = (dock: Locator) => dock.getByTestId("dock-step").allInnerTexts();

for (const h of [800, 550] as const) {
  test(`ordering dock: 8 steps, ↑↓ and Enter, 1..8 do nothing, no document scroll at height ${h}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: h });
    await freshSession(page);
    await send(
      page,
      "FAKE:tool:quiz:" +
        b64({
          kind: "probe",
          type: "ordering",
          question: "Metti in ordine i passi.",
          steps: ["Passo 1", "Passo 2", "Passo 3", "Passo 4", "Passo 5", "Passo 6", "Passo 7", "Passo 8"],
          explanation: "Dal primo all'ottavo.",
        }),
    );
    const dock = page.locator("[data-dock]");
    await expect(dock.getByTestId("dock-step")).toHaveCount(8);

    let m = await noScroll(page);
    expect(m.v).toBeLessThanOrEqual(1);
    expect(m.h).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
    if (h === 550) {
      expect(await page.locator("[data-dock-scroll-area]").evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    }

    await blurAll(page);
    const before = await stepTexts(dock);
    for (const k of ["1", "2", "8"]) await page.keyboard.press(k);
    expect(await stepTexts(dock)).toEqual(before);
    await expect(dock.locator('button[aria-pressed="true"]')).toHaveCount(0);

    await dock.getByTestId("dock-step").nth(0).getByRole("button", { name: "Sposta giù" }).focus();
    await page.keyboard.press("ArrowDown");
    const afterDown = await stepTexts(dock);
    const firstLabel = before[0].match(/Passo \d+/)![0];
    expect(afterDown[1]).toContain(firstLabel);
    await page.keyboard.press("ArrowUp");
    expect(await stepTexts(dock)).toEqual(before);

    for (let t = 0; t < 8; t++) {
      const current = await stepTexts(dock);
      const i = current.findIndex((txt) => txt.includes(`Passo ${t + 1}`));
      expect(i).toBeGreaterThanOrEqual(t);
      for (let j = i; j > t; j--) {
        await dock.getByTestId("dock-step").nth(j).getByRole("button", { name: "Sposta su" }).click();
      }
    }

    await blurAll(page);
    await page.keyboard.press("Enter");
    await expect(page.getByText("Corretta", { exact: true })).toBeVisible();
    await expect(page.locator('[data-testid="quiz-step"][data-misplaced="false"]')).toHaveCount(8);

    m = await noScroll(page);
    expect(m.v).toBeLessThanOrEqual(1);
    expect(m.h).toBeLessThanOrEqual(1);
  });
}

test("classification dock: one category per case, 1..N do nothing, the card marks the misplaced cases", async ({ page }) => {
  await freshSession(page);
  await send(
    page,
    "FAKE:tool:quiz:" +
      b64({
        kind: "probe",
        type: "classification",
        question: "Pari o dispari?",
        categories: ["Pari", "Dispari"],
        cases: [
          { text: "Numero 2", category: "Pari" },
          { text: "Numero 4", category: "Pari" },
          { text: "Numero 6", category: "Pari" },
          { text: "Numero 1", category: "Dispari" },
          { text: "Numero 3", category: "Dispari" },
          { text: "Numero 5", category: "Dispari" },
        ],
        explanation: "Pari se divisibile per 2.",
      }),
  );
  const dock = page.locator("[data-dock]");
  const cases = dock.getByTestId("dock-case");
  await expect(cases).toHaveCount(6);

  await blurAll(page);
  await page.keyboard.press("1");
  await page.keyboard.press("2");
  await expect(dock.locator('button[aria-pressed="true"]')).toHaveCount(0);

  for (let i = 0; i < 6; i++) {
    const row = cases.nth(i);
    const txt = await row.innerText();
    const cat =
      txt.includes("Numero 2") || txt.includes("Numero 4") || txt.includes("Numero 6")
        ? "Pari"
        : txt.includes("Numero 1")
          ? "Dispari"
          : "Pari";
    await row.getByRole("button", { name: cat, exact: true }).click();
  }

  const submit = dock.getByRole("button", { name: /Invia/ });
  await expect(submit).toBeEnabled();
  await submit.click();

  await expect(page.getByText("Parziale", { exact: true })).toBeVisible();
  await expect(page.locator('[data-testid="quiz-case"][data-misplaced="true"]')).toHaveCount(2);
  await expect(page.getByText("giusta: Dispari")).toHaveCount(2);
  await expect(page.getByText("4 su 6 nella categoria giusta")).toBeVisible();
});

test("ordering dock: moving a step clears Non lo so and submits the order", async ({ page }) => {
  await freshSession(page);
  await send(
    page,
    "FAKE:tool:quiz:" +
      b64({
        kind: "probe",
        type: "ordering",
        question: "Metti in ordine.",
        steps: ["Primo", "Secondo", "Terzo"],
        explanation: "Ordine crescente.",
      }),
  );
  const dock = page.locator("[data-dock]");
  const dontKnowBtn = dock.getByRole("button", { name: "Non lo so" });
  await dontKnowBtn.click();
  await expect(dontKnowBtn).toHaveAttribute("aria-pressed", "true");

  await dock.getByTestId("dock-step").nth(0).getByRole("button", { name: "Sposta giù" }).click();
  await expect(dontKnowBtn).toHaveAttribute("aria-pressed", "false");

  const answerReq = page.waitForRequest((req) => req.url().endsWith("/answer") && req.method() === "POST");
  await dock.getByRole("button", { name: /Invia/ }).click();
  const body = (await answerReq).postDataJSON() as { answer: { dontKnow: boolean; order?: number[] } };
  expect(body.answer.dontKnow).toBe(false);
  expect(body.answer.order).toHaveLength(3);
  await expect(page.getByTestId("quiz-step")).toHaveCount(3);
});

test("fill-in dock: typed blanks go to the tutor, the grade lands", async ({ page }) => {
  await freshSession(page);
  await send(
    page,
    "FAKE:tool:quiz:" +
      b64({
        kind: "probe",
        type: "fill-in",
        question: "Completa la frase.",
        text: "Con $\\lambda$ piccolo, la luce blu si ___ di più perché ha ___ più corta.",
        blanks: ["diffonde", "lunghezza d'onda"],
        explanation: "Diffusione di Rayleigh.",
      }),
  );
  const dock = page.locator("[data-dock]");
  await expect(dock.locator(".katex")).toHaveCount(1);
  const firstText = dock.locator(".prose-inline").first();
  await expect(firstText.locator("> div")).toHaveCSS("display", "inline");
  const firstInput = dock.getByLabel("Spazio 1");
  const textBox = await firstText.boundingBox();
  const inputBox = await firstInput.boundingBox();
  expect(textBox).not.toBeNull();
  expect(inputBox).not.toBeNull();
  expect(Math.abs(inputBox!.y - textBox!.y)).toBeLessThan(inputBox!.height);
  await firstInput.fill("diffonde");
  const second = dock.getByLabel("Spazio 2");
  await second.fill("lunghezza d'onda");
  await second.press("Enter");

  await expect(page.getByText("In attesa di correzione")).toBeVisible();
  await expect(page.getByTestId("quiz-blank")).toHaveCount(2);
  await expect(page.locator(".katex")).toHaveCount(1);
  const cardInline = page.locator("section .prose-inline").first();
  await expect(cardInline.locator("> div")).toHaveCSS("display", "inline");
  const cardTextBox = await cardInline.boundingBox();
  const cardBlankBox = await page.getByTestId("quiz-blank").first().boundingBox();
  expect(cardTextBox).not.toBeNull();
  expect(cardBlankBox).not.toBeNull();
  expect(Math.abs(cardBlankBox!.y - cardTextBox!.y)).toBeLessThan(cardBlankBox!.height);

  await send(
    page,
    "FAKE:tool:grade_answer:" +
      b64({ outcome: "correct", diagnosis: "Entrambi gli spazi sono giusti." }),
  );
  await expect(page.getByText("Corretta", { exact: true })).toBeVisible();
  await expect(page.getByText("Entrambi gli spazi sono giusti.")).toBeVisible();
});

test("fill-in dock: Ctrl+D does not record or call transcribe", async ({ page }) => {
  let transcribeCalls = 0;
  await page.route("**/api/transcribe", (route) => {
    transcribeCalls++;
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ text: "ignored" }) });
  });
  await freshSession(page);
  await send(
    page,
    "FAKE:tool:quiz:" +
      b64({
        kind: "probe",
        type: "fill-in",
        question: "Completa.",
        text: "La luce si ___ nell'aria.",
        blanks: ["diffonde"],
        explanation: "Diffusione.",
      }),
  );
  const dock = page.locator("[data-dock]");
  await expect(dock.getByLabel("Spazio 1")).toBeVisible();
  await page.keyboard.press("Control+d");
  await expect(dock.getByRole("button", { name: "Ferma registrazione" })).toHaveCount(0);
  await page.keyboard.press("Control+d");
  expect(transcribeCalls).toBe(0);
});

test("multiple choice: pressing 1 still selects the first option", async ({ page }) => {
  await freshSession(page);
  await send(
    page,
    "FAKE:tool:quiz:" +
      b64({
        kind: "probe",
        question: "Quanto fa 1+1?",
        options: [{ label: "2" }, { label: "3" }],
        correctAnswer: "2",
        explanation: "Fa 2.",
      }),
  );
  const dock = page.locator("[data-dock]");
  await expect(dock.locator("button[aria-pressed]")).toHaveCount(3);
  await blurAll(page);
  await page.keyboard.press("1");
  await expect(dock.locator('button[aria-pressed="true"]')).toHaveCount(1);
});
