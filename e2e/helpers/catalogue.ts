// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import { menuItem } from "./menu.ts";

type CatalogueKind = "agent" | "skill" | "integration";

/** The package's sheet in the catalogue, where its access, activation and owner are managed (#2611). */
export async function openCatalogueSheet(page: Page, kind: CatalogueKind, packageId: string) {
  await page.goto(`/catalogue/${kind}?${new URLSearchParams({ package: packageId })}`);
}

/** Picks `name` in the open sheet's « Actions » menu: the sheet stands over everything else. */
export async function sheetAction(page: Page, name: string | RegExp) {
  await page.getByRole("button", { name: "Actions", exact: true }).last().click();
  await menuItem(page, name).click();
}
