import { expect, test, type Page } from "@playwright/test";

const KEY = "ia.map.settings.v3";
const stored = (page: Page) => page.evaluate((k) => localStorage.getItem(k), KEY);
const REMOVED = /Spessore archi|Punta delle frecce|Dilatazione|Sfumatura|Opacità del bordo|Dimensione etichette regioni|Regioni/;

test("map settings: five essential controls, lesson labels off by default, saved sparsely", async ({ page }) => {
  await page.goto("/");
  const open = page.getByRole("button", { name: "Impostazioni della mappa" });
  await expect(open).toBeVisible(); // the fixture graph makes the map non-empty
  await expect.poll(() => stored(page)).toBe("{}");
  await open.click();
  const panel = page.getByTestId("map-settings-panel");
  const sliders = panel.getByRole("slider");
  await expect(sliders).toHaveCount(3);
  await expect(sliders.nth(0)).toHaveAccessibleName(/^Dimensione nodi/);
  await expect(sliders.nth(1)).toHaveAccessibleName(/^Dimensione etichette/);
  await expect(sliders.nth(2)).toHaveAccessibleName(/^Etichette fino allo zoom/);
  await expect(panel.getByRole("checkbox")).toHaveCount(2);
  await expect(panel.getByRole("checkbox", { name: "Colori di sfondo" })).toBeChecked();
  await expect(panel.getByRole("checkbox", { name: "Etichette delle lezioni" })).not.toBeChecked();
  await expect(panel.getByText(REMOVED)).toHaveCount(0);

  await panel.getByRole("checkbox", { name: "Etichette delle lezioni" }).check();
  await expect.poll(() => stored(page)).toBe('{"clusterLabels":true}');
  await page.reload();
  await page.getByRole("button", { name: "Impostazioni della mappa" }).click();
  const lessons = page.getByTestId("map-settings-panel").getByRole("checkbox", { name: "Etichette delle lezioni" });
  await expect(lessons).toBeChecked();
  await lessons.uncheck();
  await expect.poll(() => stored(page)).toBe("{}");
});

test("map settings: a legacy full blob keeps its tuning, takes the new lesson-label default, and is rewritten sparse", async ({ page }) => {
  await page.addInitScript((k) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      k,
      JSON.stringify({
        sizeUnits: "world",
        nodeSize: 3,
        edgeWidth: 2,
        arrowLength: 4,
        labelZoom: 0.35,
        labelSize: 4,
        clusterLabels: true,
        clusterLabelSize: 18,
        regions: { enabled: false, dilation: 40, blur: 60, edgeAlpha: 0.4 },
        physics: {},
      }),
    );
  }, KEY);
  await page.goto("/");
  await expect.poll(() => stored(page)).toBe('{"nodeSize":3,"regions":{"enabled":false}}');
  await page.getByRole("button", { name: "Impostazioni della mappa" }).click();
  const panel = page.getByTestId("map-settings-panel");
  await expect(panel.getByRole("checkbox", { name: "Etichette delle lezioni" })).not.toBeChecked();
  await expect(panel.getByRole("checkbox", { name: "Colori di sfondo" })).not.toBeChecked();
});

test("map settings: an unparsable stored value falls back to the defaults and is rewritten as {}", async ({ page }) => {
  await page.addInitScript((k) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(k, "{not json");
  }, KEY);
  await page.goto("/");
  await expect.poll(() => stored(page)).toBe("{}");
  await page.getByRole("button", { name: "Impostazioni della mappa" }).click();
  const panel = page.getByTestId("map-settings-panel");
  await expect(panel.getByRole("checkbox", { name: "Colori di sfondo" })).toBeChecked();
  await expect(panel.getByRole("checkbox", { name: "Etichette delle lezioni" })).not.toBeChecked();
});

test("map settings: moving one slider stores only that field", async ({ page }) => {
  await page.goto("/");
  await expect.poll(() => stored(page)).toBe("{}");
  await page.getByRole("button", { name: "Impostazioni della mappa" }).click();
  const slider = page.getByTestId("map-settings-panel").getByRole("slider").nth(0);
  await slider.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => stored(page)).toBe('{"nodeSize":3}');
  await page.keyboard.press("ArrowLeft");
  await expect.poll(() => stored(page)).toBe("{}");
});

/** Records every canvas stroke (colour, width, alpha) so the rings can be asserted without reading pixels. */
async function recordStrokes(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __strokes: Array<{ style: string; width: number; alpha: number }> };
    w.__strokes = [];
    const proto = CanvasRenderingContext2D.prototype;
    const orig = proto.stroke;
    proto.stroke = function (this: CanvasRenderingContext2D, path?: Path2D) {
      w.__strokes.push({ style: String(this.strokeStyle), width: this.lineWidth, alpha: this.globalAlpha });
      return path === undefined ? (orig as () => void).call(this) : orig.call(this, path);
    };
  });
}

/** Replaces the statuses of the fetched snapshot: the Nth drawn proposition takes statuses[N]. */
async function routeStatuses(page: Page, statuses: Array<"shaky" | "missed" | undefined>) {
  await page.route("**/api/graph", async (route) => {
    const res = await route.fetch();
    const snap = await res.json();
    const real = snap.nodes.filter((n: { id: string }) => !n.id.startsWith("arg_"));
    for (const n of snap.nodes) delete n.status;
    statuses.forEach((status, i) => {
      if (status && real[i]) real[i].status = status;
    });
    await route.fulfill({ response: res, json: snap });
  });
}

const strokesOf = (page: Page) =>
  page.evaluate(() => {
    const strokes = (window as unknown as { __strokes: Array<{ style: string; width: number; alpha: number }> }).__strokes;
    const root = getComputedStyle(document.documentElement);
    const warn = root.getPropertyValue("--warn").trim();
    const bad = root.getPropertyValue("--bad").trim();
    return {
      all: strokes,
      warn: strokes.filter((s) => s.style === warn),
      bad: strokes.filter((s) => s.style === bad),
      warnColor: warn,
      badColor: bad,
    };
  });

test("AC1: the map strokes a warn ring on a shaky concept and a bad ring on a missed one", async ({ page }) => {
  await recordStrokes(page);
  await routeStatuses(page, ["shaky", "missed"]);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Impostazioni della mappa" })).toBeVisible();

  await expect
    .poll(async () => {
      const s = await strokesOf(page);
      return { warn: s.warn.length > 0, bad: s.bad.length > 0 };
    })
    .toEqual({ warn: true, bad: true });

  const rings = [...(await strokesOf(page)).warn, ...(await strokesOf(page)).bad];
  // Visible by default: full alpha, and a positive constant-width screen-space stroke.
  for (const ring of rings) {
    expect(ring.alpha).toBe(1);
    expect(ring.width).toBeGreaterThan(0);
  }
});

test("AC1: a map with no shaky or missed concept strokes no warn or bad ring", async ({ page }) => {
  await recordStrokes(page);
  await routeStatuses(page, []);
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Impostazioni della mappa" })).toBeVisible();
  // Let the first frames paint (the map strokes node discs and arrows too), then assert no ring colour was used.
  await expect.poll(async () => (await strokesOf(page)).all.length).toBeGreaterThan(3);
  expect((await strokesOf(page)).warn).toEqual([]);
  expect((await strokesOf(page)).bad).toEqual([]);
});

test("top bar map commands, quiet canvas, overlays and route cleanup", async ({ page }) => {
  await page.route("**/api/jobs", (route) =>
    route.fulfill({
      json: [{ id: "j-map-1", kind: "map", title: "Estrazione mappa", status: "running", activity: "Analizzo lezione", updatedAt: new Date().toISOString() }],
    }),
  );
  await page.goto("/");

  const bar = page.locator("header.topbar");
  await expect(bar.locator(":scope > div")).toHaveCount(1);
  expect((await bar.boundingBox())!.height).toBe(36);

  await expect(bar.getByRole("button", { name: "Cerca nodi" })).toBeVisible();
  await expect(bar.getByRole("button", { name: "Catene" })).toBeVisible();
  await expect(bar.getByTestId("update-map")).toBeVisible();
  await expect(bar.getByTestId("update-map")).toBeDisabled();
  await expect(bar.getByTestId("update-map")).toHaveAccessibleName("Aggiorno…");
  await expect(bar.getByRole("button", { name: "Impostazioni della mappa" })).toBeVisible();

  await expect(page.getByText("fondamenta → concetti derivati")).toHaveCount(0);
  await expect(page.getByText(/^Prossima/)).toHaveCount(0);
  const mapRoot = page.locator(".map-root");
  await expect(mapRoot.getByText("Estrazione mappa")).toHaveCount(0);
  await expect(mapRoot.getByRole("button")).toHaveCount(0);
  await expect(mapRoot.locator("input")).toHaveCount(0);

  await bar.getByRole("button", { name: "Catene" }).click();
  await expect(page.getByTestId("chain-table-overlay")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("chain-table-overlay")).toHaveCount(0);

  await bar.getByRole("button", { name: "Impostazioni della mappa" }).click();
  const panel = page.getByTestId("map-settings-panel");
  await expect(panel).toBeVisible();
  const box = (await panel.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(box.y).toBeGreaterThanOrEqual(36);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width);
  expect(box.y + box.height).toBeLessThanOrEqual(vp.height);
  expect(
    await panel.evaluate((el, [x, y]) => el.contains(document.elementFromPoint(x, y)), [box.x + box.width / 2, box.y + box.height / 2]),
  ).toBe(true);

  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);

  await page.goto("/#/c/demo");
  await expect(page.getByTestId("next-action")).toBeVisible();
  await expect(bar.getByRole("button", { name: "Cerca nodi" })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Catene" })).toHaveCount(0);
  await expect(bar.getByTestId("update-map")).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Impostazioni della mappa" })).toHaveCount(0);
});

test("top bar expandable search filters visible nodes", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __texts: string[] };
    w.__texts = [];
    const orig = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text: string, x: number, y: number, maxWidth?: number) {
      w.__texts.push(String(text));
      return maxWidth === undefined ? orig.call(this, text, x, y) : orig.call(this, text, x, y, maxWidth);
    };
  });
  await page.goto("/");

  const bar = page.locator("header.topbar");
  await expect(bar.getByRole("textbox", { name: "Cerca nodi" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __texts: string[] }).__texts)).toEqual(
    expect.arrayContaining(["Primo passo", "Secondo passo", "Progresso"]),
  );

  await bar.getByRole("button", { name: "Cerca nodi" }).click();
  const input = bar.getByRole("textbox", { name: "Cerca nodi" });
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  expect((await bar.boundingBox())!.height).toBe(36);

  await page.evaluate(() => {
    (window as unknown as { __texts: string[] }).__texts = [];
  });
  await input.fill("Secondo passo");
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __texts: string[] }).__texts))
    .toContain("Secondo passo");
  const drawn = await page.evaluate(() => (window as unknown as { __texts: string[] }).__texts);
  expect(drawn).not.toContain("Primo passo");
  expect(drawn).not.toContain("Progresso");

  // Active query stays open on canvas click; clearing restores all nodes.
  await page.locator(".map-root canvas").click({ position: { x: 20, y: 20 } });
  await expect(input).toBeVisible();
  await expect(input).toHaveValue("Secondo passo");

  await page.evaluate(() => {
    (window as unknown as { __texts: string[] }).__texts = [];
  });
  await bar.getByRole("button", { name: "Cancella ricerca" }).click();
  await expect(input).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __texts: string[] }).__texts))
    .toEqual(expect.arrayContaining(["Primo passo", "Secondo passo", "Progresso"]));

  // Empty search collapses on outside click.
  await bar.getByRole("button", { name: "Cerca nodi" }).click();
  await expect(input).toBeVisible();
  await page.locator(".map-root canvas").click({ position: { x: 20, y: 20 } });
  await expect(input).toHaveCount(0);

  await bar.getByRole("button", { name: "Cerca nodi" }).click();
  await input.fill("nessun-match-xyz");
  await expect(bar.getByText("Nessun nodo corrisponde.")).toBeVisible();
  expect((await bar.boundingBox())!.height).toBe(36);

  await page.keyboard.press("Escape");
  await expect(bar.getByRole("textbox", { name: "Cerca nodi" })).toHaveCount(0);
  await expect(bar.getByText("Nessun nodo corrisponde.")).toHaveCount(0);
});

test("Aggiorna mappa disabled without pending sources, triggers extraction when pending, and empty map shows only update", async ({ page }) => {
  let sources: Array<Record<string, unknown>> = [];
  let extractCalls = 0;
  let extractFail = false;
  let emptyGraph = false;

  await page.route("**/api/graph/sources", (route) => route.fulfill({ json: sources }));
  await page.route("**/api/graph/extract", (route) => {
    extractCalls++;
    if (extractFail) return route.fulfill({ status: 500, json: { error: "Estrazione fallita" } });
    return route.fulfill({ json: { jobs: [] } });
  });
  await page.route("**/api/graph", async (route) => {
    if (!emptyGraph) return route.fallback();
    return route.fulfill({
      json: {
        nodes: [],
        edges: [],
        logicalEdges: [],
        impLinks: [],
        propositions: [],
        chains: [],
        clusters: [],
        sessions: {},
        courses: [],
        nodeSessions: {},
      },
    });
  });

  await page.goto("/");
  const bar = page.locator("header.topbar");
  const update = bar.getByTestId("update-map");
  await expect(update).toBeDisabled();
  await expect(update).toHaveAccessibleName("Aggiorna mappa (0)");

  sources = [
    {
      id: "demo/0003-nuova",
      course: "demo",
      lessonTitle: "Nuova",
      lessonNumber: 3,
      lessonPath: "courses/demo/lessons/03-nuova.html",
      covered: false,
      stale: false,
      isolated: 0,
    },
  ];
  await page.reload();
  await expect(update).toBeEnabled();
  await expect(update).toHaveAccessibleName("Aggiorna mappa (1)");
  await update.click();
  await expect.poll(() => extractCalls).toBe(1);

  extractFail = true;
  await update.click();
  await expect(page.locator(".map-root").getByRole("alert")).toContainText("Estrazione fallita");
  expect((await bar.boundingBox())!.height).toBe(36);

  emptyGraph = true;
  await page.reload();
  await expect(page.getByText("La mappa è vuota")).toBeVisible();
  await expect(update).toBeVisible();
  await expect(bar.getByRole("button", { name: "Cerca nodi" })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Catene" })).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Impostazioni della mappa" })).toHaveCount(0);
});
