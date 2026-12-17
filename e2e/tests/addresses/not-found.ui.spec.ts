// SPDX-License-Identifier: Apache-2.0

/**
 * What the router answers for an address it does not serve (spec §5.4, §7): a former address is
 * the bare not-found screen, with no redirect; an unknown page inside an organization the reader
 * opens says so inside the shell of its level (the Work frame, its sidebar kept; the Organization
 * shell), an unknown account page inside the Account shell; space settings under `all` are such a
 * page.
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import type { Page } from "@playwright/test";
import { accountPath, addressesOf, atPath, notFoundTitle } from "../../helpers/addresses.ts";
import { createSpace, registerUser } from "../../helpers/seed.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";

/** The Work shell's chrome: the switcher at the head of its sidebar. */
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
    await expect(notFoundTitle(page), path).toBeVisible();
    await expect(page, path).toHaveURL(atPath(path));
    await expect(switcher(page), path).toHaveCount(0);
  }
});

test("an organization named by its id opens under its slug", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(`/o/${browserCtx.org.orgId}/settings/members`);
  await expect(page).toHaveURL(atPath(at.settings("members")));
  await expect(notFoundTitle(page)).toHaveCount(0);
});

test("an unknown organization answers the bare not-found screen", async ({
  authedPage: page,
  browserCtx,
}) => {
  const unknown = addressesOf({ ...browserCtx.org, orgSlug: `${browserCtx.org.orgSlug}-nope` });
  await page.goto(unknown.studio("agents"));
  await expect(notFoundTitle(page)).toBeVisible();
  await expect(switcher(page)).toHaveCount(0);
});

test("an unknown page of a space shows not-found inside the Work shell", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio("no-such-page"));
  await expect(page.getByRole("main").filter({ has: notFoundTitle(page) })).toBeVisible();
  await expect(switcher(page)).toBeVisible();
  // The sidebar still leads into the Studio of the same space.
  await page.getByRole("link", { name: "Agents", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.studio("agents")));
});

test("an unknown settings page and an unknown account page show not-found in their own shell", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  // A rail shell (Organization, Account) opens its rail on « Retour »; the Instance shell has none.
  const back = page.getByRole("link", { name: "Retour", exact: true }).first();

  await page.goto(at.settings("nope"));
  await expect(page.getByRole("main").filter({ has: notFoundTitle(page) })).toBeVisible();
  await expect(back).toBeVisible();
  await expect(page.getByText(browserCtx.org.orgName, { exact: true }).first()).toBeVisible();
  await expect(switcher(page)).toHaveCount(0);

  await page.goto(`${accountPath()}/nope`);
  await expect(page.getByRole("main").filter({ has: notFoundTitle(page) })).toBeVisible();
  await expect(back).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Compte", exact: true })).toBeVisible();
  await expect(switcher(page)).toHaveCount(0);
});

test("space settings under « Tous les espaces » are not found; the space's own open", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.all("settings/general"));
  await expect(notFoundTitle(page)).toBeVisible();
  await expect(switcher(page)).toBeVisible();

  await page.goto(at.spaceSettings("general"));
  await expect(switcher(page)).toBeVisible();
  await expect(notFoundTitle(page)).toHaveCount(0);
});

test("a space the reader cannot enter answers not-found, and the home does not reopen it", async ({
  request,
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  // A real closed space of the organization, and a member assigned to the default space only: an
  // owner or an administrator holds a role in every team space, a member only where assigned.
  const closed = await createSpace(orgOnlyClient, `Closed ${Date.now()}`);
  const configured = await orgOnlyClient.patch(`/spaces/${closed.id}`, { visibility: "closed" });
  expect(configured.status()).toBe(200);
  const member = await registerUser(request);
  const invited = await orgOnlyClient.post(`/orgs/${browserCtx.org.orgId}/members`, {
    email: member.email,
    role: "member",
    space_assignments: [{ spaceId: browserCtx.org.defaultSpaceId, preset_role: "builder" }],
  });
  expect(invited.status()).toBe(201);
  const { token } = await invited.json();
  const accepted = await request.post(`/invite/${token}/accept`, {
    headers: { Cookie: member.cookie, Origin: E2E_BASE_URL },
  });
  expect(accepted.status()).toBe(200);

  const at = addressesOf(browserCtx.org);
  const context = await createAuthedContext(browser, member);
  const page = await context.newPage();
  try {
    await page.goto(at.studio("agents", closed.id));
    await expect(notFoundTitle(page)).toBeVisible();
    await expect(page).toHaveURL(atPath(at.studio("agents", closed.id)));

    await page.goto(at.home());
    await expect(page).not.toHaveURL(atPath(at.home()));
    await expect(switcher(page)).toBeVisible();
    await expect(notFoundTitle(page)).toHaveCount(0);
    expect(page.url()).not.toContain(closed.id);
  } finally {
    await context.close();
  }
});
