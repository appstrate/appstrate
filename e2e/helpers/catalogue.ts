// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import type { Addresses } from "./addresses.ts";
import { menuItem } from "./menu.ts";

/**
 * A package's sheet in the Organization shell, where its access, owner, versions and the other
 * package-level actions are managed (#2652).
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

/** Picks `name` in the sheet's « Actions » menu. */
export async function sheetAction(page: Page, name: string | RegExp) {
  await openSheetActions(page);
  await menuItem(page, name).click();
}
