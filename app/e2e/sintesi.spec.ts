import { expect, test } from "@playwright/test";

test("Sintesi numbers nodes without zero padding and shows no counter row", async ({ page }) => {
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

  await page.goto("/#/r/courses%2Fdemo%2Freference%2Fsintesi.html");
  await expect(page.getByRole("heading", { name: /Nodi concettuali/ })).toBeVisible();
  await expect(page.getByText("Nodo 1", { exact: true })).toBeVisible();
  await expect(page.getByText("Nodo 2", { exact: true })).toBeVisible();
  await expect(page.getByText(/Nodo 0\d/)).toHaveCount(0);
  await expect(page.getByText(/verità \/ assiomi/)).toHaveCount(0);
  await expect(page.getByText(/^\d+\s+derivazioni$/)).toHaveCount(0);
  await expect(page.getByText(/^\d+\s+formule$/)).toHaveCount(0);
});
