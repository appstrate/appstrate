// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization shell's « Retour » leads back to the Work address the reader left (spec §6.6), filters included.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import type { Page } from "@playwright/test";
import { ALL_SPACES, addressesOf, atPath, underPath } from "../../helpers/addresses.ts";
import { Sidebar } from "../../pages/sidebar.ts";

const back = (page: Page) => page.getByRole("link", { name: "Retour", exact: true }).first();

test("« Retour » from the settings returns to the Studio page the reader came from", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const from = `${at.studio("runs")}?status=failed`;
  await page.goto(from);
  await expect(page.getByTestId("org-switcher-button")).toBeVisible();

  await page.getByRole("link", { name: "Paramètres de l'organisation", exact: true }).click();
  await expect(page).toHaveURL(underPath(at.settings()));
  // The Organization shell: the Work shell's switcher is not drawn.
  await expect(page.getByTestId("org-switcher-button")).toHaveCount(0);

  await back(page).click();
  await expect(page).toHaveURL(atPath(at.studio("runs")));
  expect(new URL(page.url()).searchParams.get("status")).toBe("failed");
});

test("« Retour » from the catalogue returns to the chat address the reader came from", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.chat(ALL_SPACES));
  await expect(page.getByTestId("org-switcher-button")).toBeVisible();

  // The chat's sidebar has no entry for it: the profile's menu leads there.
  await new Sidebar(page).followProfileEntry("Catalogue");
  await expect(page).toHaveURL(underPath(at.catalogue()));

  await back(page).click();
  await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES)));
});
