// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization frame is a full page with its own rail, not a dialog over the dashboard; its
 * « Retour » leads back to the Work address the reader left (spec §6.6), filters included.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import type { Page } from "@playwright/test";
import { ALL_SPACES, addressesOf, atPath, underPath } from "../../helpers/addresses.ts";

const back = (page: Page) => page.getByRole("link", { name: "Retour", exact: true }).first();

test("« Retour » from the settings returns to the Studio page the reader came from", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const from = `${at.studio("runs")}?status=failed`;
  await page.goto(from);
  await expect(page.getByTestId("org-switcher-button")).toBeVisible();

  await page.getByRole("link", { name: "Paramètres", exact: true }).click();
  await expect(page).toHaveURL(underPath(at.settings()));
  // A full page: no dialog over a dashboard, and the Work frame's switcher is gone.
  await expect(page.getByRole("dialog")).toHaveCount(0);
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

  await page.getByRole("link", { name: "Catalogue", exact: true }).click();
  await expect(page).toHaveURL(underPath(at.catalogue()));
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await back(page).click();
  await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES)));
});
