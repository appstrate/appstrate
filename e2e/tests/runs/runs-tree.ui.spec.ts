// SPDX-License-Identifier: Apache-2.0

/** The runs list as roots that unfold, and the way from a filter to the sub-runs it also matches. */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { stubRunTree } from "../../helpers/run-tree.ts";

test("roots unfold with the keyboard, and a filter leads to the sub-runs it matches", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { treeReads } = await stubRunTree(page, browserCtx.org.defaultSpaceId);
  await page.goto(addressesOf(browserCtx.org).studio("runs"));

  const table = page.getByRole("table", { name: "Liste des runs" });
  const run = (name: string) => table.getByRole("link", { name, exact: true });
  await expect(run("Run #42 (Veille concurrentielle), 3 sous-runs, 1 échec")).toBeVisible();
  await expect(run("Run #64 (Brouillon de réponse)")).toBeVisible();
  await expect(table.getByText("Rapport comparatif")).toHaveCount(0);
  expect(treeReads).toEqual([]);

  const root = page.getByRole("button", { name: "Sous-runs de Veille concurrentielle #42" });
  await root.focus();
  await page.keyboard.press("Enter");
  await expect(root).toHaveAttribute("aria-expanded", "true");
  await expect(run("Run #16 (Rapport comparatif), sous-run de niveau 1, 1 sous-run")).toBeVisible();
  await expect(run("Run #119 (Recherche web), sous-run de niveau 1")).toBeVisible();

  // From the root's button, Tab crosses the row's link to the next row's button.
  const middle = page.getByRole("button", { name: "Sous-runs de Rapport comparatif #16" });
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(middle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(run("Fiche fournisseur, sous-run de niveau 2")).toBeVisible();
  expect(treeReads).toEqual(["veille"]);

  await page.getByRole("button", { name: /^Statut/ }).click();
  await page.getByRole("option", { name: "échoué", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(run("Run #64 (Brouillon de réponse)")).toBeVisible();
  await expect(run("Run #42 (Veille concurrentielle), 3 sous-runs, 1 échec")).toHaveCount(0);
  await expect(page.getByText("1 sous-run correspond aussi.")).toBeVisible();

  await page.getByRole("button", { name: "Les afficher", exact: true }).click();
  const parent = table.getByRole("link", { name: /^Veille concurrentielle #42/ });
  const everyFailure = async () => {
    await expect(run("Run #64 (Brouillon de réponse)")).toBeVisible();
    await expect(run("Run #119 (Recherche web)")).toBeVisible();
    await expect(parent).toHaveAttribute("href", /\/agents\/@acme\/veille\/runs\/veille$/);
    await expect(page.getByRole("button", { name: /^Sous-runs de/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Les afficher", exact: true })).toHaveCount(0);
  };
  await everyFailure();
  await expect(page).toHaveURL(/[?&]level=all(&|$)/);

  await page.reload();
  await everyFailure();
});
