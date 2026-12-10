// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import { menuItem } from "./menu.ts";

type CatalogueKind = "agent" | "skill" | "integration";

/** The package's sheet in the catalogue, where its access, activation and owner are managed (#2611). */
export async function openCatalogueSheet(page: Page, kind: CatalogueKind, packageId: string) {
  await page.goto(`/catalogue/${kind}?${new URLSearchParams({ package: packageId })}`);
}

/**
 * Picks `name` in the open sheet's « Actions » menu. Scoped to the catalogue dialog: opened from a
 * package page, the page's own « Actions » stays in the DOM under the overlay.
 */
export async function sheetAction(page: Page, name: string | RegExp) {
  await page.getByRole("dialog").getByRole("button", { name: "Actions", exact: true }).click();
  await menuItem(page, name).click();
}
