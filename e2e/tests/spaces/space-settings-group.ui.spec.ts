// SPDX-License-Identifier: Apache-2.0

/**
 * A space's settings are the Studio sidebar's third group, « Espace de travail » (Général, Membres,
 * Clés API, Webhooks, Utilisateurs finaux), not a secondary rail inside the page. The group is the
 * space's: absent under « Tous les espaces » and in the chat.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath } from "../../helpers/addresses.ts";

const sidebar = (page: Page) => page.locator("#app-sidebar");
const groupTitle = (page: Page) => sidebar(page).getByText("Espace de travail", { exact: true });

test("in a space the sidebar carries its settings; under « Tous les espaces » and in the chat it does not", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio("agents"));
  await expect(groupTitle(page)).toBeVisible();
  for (const name of ["Général", "Membres", "Clés API", "Webhooks", "Utilisateurs finaux"]) {
    await expect(sidebar(page).getByRole("link", { name, exact: true }), name).toBeVisible();
  }

  // An entry opens the page, which takes the full width: no rail of its own beside it.
  await sidebar(page).getByRole("link", { name: "Membres", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("members")));
  await expect(sidebar(page).getByRole("link", { name: "Membres", exact: true })).toHaveAttribute(
    "data-active",
    "true",
  );
  await expect(page.getByRole("navigation", { name: "Espace de travail" })).toHaveCount(0);

  await page.goto(at.all("agents"));
  await expect(sidebar(page).getByRole("link", { name: "Agents", exact: true })).toBeVisible();
  await expect(groupTitle(page)).toHaveCount(0);

  await page.goto(at.chat(browserCtx.org.defaultSpaceId));
  await expect(
    page.getByRole("textbox", { name: "Message Appstrate…", exact: true }),
  ).toBeVisible();
  await expect(groupTitle(page)).toHaveCount(0);
  await page.goto(at.chat(ALL_SPACES));
  // The chat has drawn before its absence is read: an absence holds as soon as nothing rendered.
  await expect(
    page.getByRole("textbox", { name: "Message Appstrate…", exact: true }),
  ).toBeVisible();
  await expect(groupTitle(page)).toHaveCount(0);
});
