import { expect, test } from "@playwright/test";

test("AC3 (#98): the guide covers FSRS, retention, daily limits and subdecks with their values", async ({ page }) => {
  await page.goto("/#/guida-anki");

  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /FSRS/ })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /ritenzione desiderata/i })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /limiti giornalieri/i })).toBeVisible();
  await expect(page.getByRole("heading", { level: 2, name: /sottomazzi/i })).toBeVisible();

  const main = page.locator("main");
  await expect(main).toContainText("Anki 26.11");
  await expect(main).toContainText("0.90");
  await expect(main).toContainText("Save to All Subdecks");
  await expect(main).toContainText("Optimize");
  await expect(main).toContainText("Proxi::<nome del capitolo>");
  await expect(main).toContainText(/New cards\/day a 20\b/);
  await expect(main).toContainText(/Maximum reviews\/day a 200\b/);

  await expect(page.getByRole("navigation", { name: "Percorso" })).toContainText("Come configurare Anki");
});

test("AC4 (#98): Indietro goes home when opened directly and back to the opener otherwise", async ({ page }) => {
  await page.goto("about:blank");
  await page.goto("/#/guida-anki");
  await page.getByRole("button", { name: "Indietro", exact: true }).click();
  await expect(page).toHaveURL(/\/#\/$/);

  await page.goto("/#/c/demo");
  await expect(page.getByTestId("next-action")).toBeVisible();
  await page.evaluate(() => {
    location.hash = "#/guida-anki";
  });
  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();
  await page.getByRole("button", { name: "Indietro", exact: true }).click();
  await expect(page).toHaveURL(/#\/c\/demo$/);

  await page.evaluate(() => {
    location.hash = "#/guida-anki";
  });
  await expect(page.getByRole("heading", { level: 1, name: "Come configurare Anki" })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/#\/c\/demo$/);
});
