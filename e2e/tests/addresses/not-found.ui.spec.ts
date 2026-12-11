// SPDX-License-Identifier: Apache-2.0

/**
 * What the router answers for an address it does not serve (spec §5.4, §7): a former address is
 * the bare not-found screen, with no redirect; an unknown page inside an organization the reader
 * opens says so inside the Work frame, its sidebar kept; space settings under `all` are such a
 * page.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import type { Page } from "@playwright/test";
import { addressesOf, atPath, orgPath } from "../../helpers/addresses.ts";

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

test("an organization's former addresses answer not-found, at that address", async ({
  authedPage: page,
  browserCtx,
}) => {
  const slug = browserCtx.org.orgSlug;
  // The chat lives in a Work scope (`/s/<all|space>/chat`); « Accès MCP » and the access grants
  // are « Applications » (`me/apps`); « Mes connexions » is the account's (`/account/connections`).
  const former = [
    orgPath(slug, "chat"),
    orgPath(slug, "chat/some-conversation"),
    orgPath(slug, "me/mcp-access"),
    orgPath(slug, "settings/access-grants"),
    orgPath(slug, "me/connections"),
  ];
  for (const path of former) {
    await page.goto(path);
    await expect(page.getByText(NOT_FOUND), path).toBeVisible();
    await expect(page, path).toHaveURL(atPath(path));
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
