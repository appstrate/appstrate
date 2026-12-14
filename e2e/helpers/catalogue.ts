// SPDX-License-Identifier: Apache-2.0

import { expect, type Locator, type Page } from "@playwright/test";
import type { Addresses } from "./addresses.ts";
import { menuItem } from "./menu.ts";

/**
 * A package's sheet in the Organization shell, where its access, owner, versions and the other
 * package-level actions are managed.
 */
export async function openPackageSheet(page: Page, at: Addresses, packageId: string) {
  await page.goto(at.packageSheet(packageId));
}

/**
 * Opens the sheet's « Actions » menu: the page's own, in its header (a file's pane on « Fichiers »
 * carries an « Actions » menu of its own).
 */
export async function openSheetActions(page: Page) {
  await page.getByRole("banner").locator("[data-page-actions-trigger]").click();
}

/**
 * Opens the sheet's « Accès » tab, where its owner, the spaces with access and each one's switch
 * are decided, and returns its panel. Save is the save bar's (`audience-submit`), gone once saved.
 */
export async function openSheetAccess(page: Page) {
  await page.getByRole("tab", { name: /^(Accès|Access)$/ }).click();
  const panel = page.getByRole("tabpanel");
  await panel.getByTestId("audience-space-axis-trigger").waitFor();
  return panel;
}

/** A Découvrir card's « Gérer l'accès… »: it leads to the package sheet's « Accès » tab. */
export async function openCardAccess(page: Page, card: Locator) {
  await card.getByRole("button", { name: /^(Gérer l'accès…|Manage access…)/ }).click();
  await expect(page).toHaveURL(/#access$/);
  const panel = page.getByRole("tabpanel");
  await panel.getByTestId("audience-space-axis-trigger").waitFor();
  return panel;
}

/** Picks `name` in the sheet's « Actions » menu. */
export async function sheetAction(page: Page, name: string | RegExp) {
  await openSheetActions(page);
  await menuItem(page, name).click();
}
