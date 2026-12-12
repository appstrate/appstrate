// SPDX-License-Identifier: Apache-2.0

/**
 * What the router answers for an address it does not serve (spec §5.4, §7): a former address is
 * the bare not-found screen, with no redirect; an unknown page inside an organization the reader
 * opens says so inside the Work frame, its sidebar kept; space settings under `all` are such a
 * page.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import type { Page } from "@playwright/test";
import { addressesOf, atPath } from "../../helpers/addresses.ts";

const NOT_FOUND = "Cette page n'existe pas ici.";

/** The Work frame's chrome: the switcher at the head of its sidebar. */
const switcher = (page: Page) => page.getByTestId("org-switcher-button");

test("every former address answers the bare not-found screen, at that address", async ({
  authedPage: page,
  browserCtx,
}) => {
  // Opening the organization once first: the former addresses are refused even to a reader
  // with a remembered organization.
  await page.goto(addressesOf(browserCtx.org).studio());
  await expect(switcher(page)).toBeVisible();
  const former = [
    "/dashboard",
    "/agents",
    "/runs",
    "/chat",
    "/catalogue",
    "/org-settings/members",
    "/org-settings/my-access",
    "/workspace-settings/general",
    "/preferences/general",
    "/preferences/connections",
  ];
  for (const path of former) {
    await page.goto(path);
    await expect(page.getByText(NOT_FOUND), path).toBeVisible();
    await expect(page, path).toHaveURL(atPath(path));
    await expect(switcher(page), path).toHaveCount(0);
  }
});

test("an unknown organization answers the bare not-found screen", async ({
  authedPage: page,
  browserCtx,
}) => {
  const unknown = addressesOf({ ...browserCtx.org, orgSlug: `${browserCtx.org.orgSlug}-nope` });
  await page.goto(unknown.studio("agents"));
  await expect(page.getByText(NOT_FOUND)).toBeVisible();
  await expect(switcher(page)).toHaveCount(0);
});

test("an unknown page of a space shows not-found inside the Work frame", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio("no-such-page"));
  await expect(page.getByRole("main").getByText(NOT_FOUND)).toBeVisible();
  await expect(switcher(page)).toBeVisible();
  // The sidebar still leads into the Studio of the same space.
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.studio("agents")));
});

test("space settings under « Tous les espaces » are not found; the space's own open", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.all("settings/general"));
  await expect(page.getByText(NOT_FOUND)).toBeVisible();
  await expect(switcher(page)).toBeVisible();

  await page.goto(at.spaceSettings("general"));
  await expect(switcher(page)).toBeVisible();
  await expect(page.getByText(NOT_FOUND)).toHaveCount(0);
});

test("a space the reader cannot enter answers not-found, and the home does not reopen it", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  // No such space in the organization: nothing the reader could enter.
  const unknown = "spc_00000000-0000-4000-8000-000000000000";
  await page.goto(at.studio("agents", unknown));
  await expect(page.getByText(NOT_FOUND)).toBeVisible();
  await expect(page).toHaveURL(atPath(at.studio("agents", unknown)));

  await page.goto(at.home());
  await expect(page).not.toHaveURL(atPath(at.home()));
  await expect(switcher(page)).toBeVisible();
  await expect(page.getByText(NOT_FOUND)).toHaveCount(0);
  expect(page.url()).not.toContain(unknown);
});
