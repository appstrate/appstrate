// SPDX-License-Identifier: Apache-2.0

/**
 * Personal spaces, end to end (RBAC spec §3.6).
 *
 * Two things a route test cannot show: that the switcher actually offers
 * "Mon espace" pinned above the team spaces, and that an agent authored there
 * is invisible to the rest of the organization in the SPA — the library page a
 * colleague opens, and the direct URL an admin might be handed.
 */

import type { APIRequestContext, Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, registerUser, type AuthResult } from "../../helpers/seed.ts";
import { createApiClient } from "../../helpers/api-client.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";
import { addressesOf, packageListRest, packageRest } from "../../helpers/addresses.ts";

/** Every space `GET /api/spaces` shows this session, personal flag included. */
async function listSpaces(
  request: APIRequestContext,
  cookie: string,
  orgId: string,
): Promise<Array<{ id: string; personal: boolean; isDefault: boolean }>> {
  const res = await request.get("/api/spaces", { headers: { Cookie: cookie, "X-Org-Id": orgId } });
  expect(res.status()).toBe(200);
  return (await res.json()).data;
}

async function personalSpaceOf(
  request: APIRequestContext,
  cookie: string,
  orgId: string,
): Promise<string> {
  const own = (await listSpaces(request, cookie, orgId)).filter((s) => s.personal);
  expect(own).toHaveLength(1);
  return own[0]!.id;
}

test("the switcher pins the caller's own space above the team spaces", async ({
  authedPage: page,
  request,
  browserCtx,
}) => {
  // Provisioned when the org was created; the listing below is also what would
  // repair it, so this asserts the wire flag as well as the UI.
  const personalId = await personalSpaceOf(request, browserCtx.auth.cookie, browserCtx.org.orgId);

  await page.goto(addressesOf(browserCtx.org).studio(packageListRest("agent")));
  // The switcher opens on the caller's own context: the workspaces column
  // already lists the current organisation's spaces.
  await new Sidebar(page).openSwitcher();

  const personalItem = page.getByTestId(`space-item-${personalId}`);
  await expect(personalItem).toBeVisible();
  // The label on its own element: the row opens on the owner's tile (their initials).
  await expect(personalItem.getByText(/^(Mon espace|My space)$/)).toBeVisible();

  // Pinned: the personal entry comes before the default team space in the menu.
  const items = await page.getByTestId(/^space-item-/).all();
  const ids = await Promise.all(items.map((item) => item.getAttribute("data-testid")));
  expect(ids[0]).toBe(`space-item-${personalId}`);
  expect(ids).toContain(`space-item-${browserCtx.org.defaultSpaceId}`);
});

test("an agent authored in a personal space is invisible to a colleague and to the admin", async ({
  request,
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const author = await registerUser(request);
  const colleague = await registerUser(request);

  async function join(user: AuthResult) {
    const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
      email: user.email,
      role: "member",
      space_assignments: [],
    });
    expect(invited.status()).toBe(201);
    const { token } = await invited.json();
    const accepted = await request.post(`/invite/${token}/accept`, {
      headers: { Cookie: user.cookie, Origin: E2E_BASE_URL },
    });
    expect(accepted.status()).toBe(200);
  }
  await join(author);
  await join(colleague);

  const personalId = await personalSpaceOf(request, author.cookie, orgId);
  const authorClient = createApiClient(request, {
    cookie: author.cookie,
    orgId,
    spaceId: personalId,
  });
  const scope = `@personal-${Date.now().toString(36)}`;
  const name = `draft-${Date.now().toString(36)}`;
  await createAgent(authorClient, scope, name);
  const at = addressesOf(browserCtx.org);
  const catalogueMap = at.catalogue("agent", "spaces");

  // The author sees it in their own space. The catalogue renders the manifest's
  // `display_name`, never the package id, and a row's name is named after it — a link to the
  // package's sheet, or for a holder of the access right a button opening « Accès » — so the agent
  // gets a name of its own.
  // Matching on the package id there would find nothing and make the
  // `toHaveCount(0)` below pass vacuously.
  const libraryRow = (page: Page) =>
    page
      .getByRole("link", { name: `Test Agent ${name}`, exact: true })
      .or(page.getByRole("button", { name: `Test Agent ${name}`, exact: true }));
  const authorContext = await createAuthedContext(browser, author);
  try {
    const authorPage = await authorContext.newPage();
    await authorPage.goto(catalogueMap);
    await expect(libraryRow(authorPage)).toBeVisible();
    await authorPage.goto(at.studio(packageRest("agent", `${scope}/${name}`), personalId));
    // The detail page DOES print the id, under the display name.
    await expect(authorPage.getByText(`${scope}/${name}`).first()).toBeVisible();
  } finally {
    await authorContext.close();
  }

  // Nobody else does — a colleague in the same org, and the org OWNER, each in
  // the space they can actually enter. The direct URL is the important half:
  // the library merely omits it, the detail route has to refuse it.
  for (const other of [colleague, browserCtx.auth]) {
    const context = await createAuthedContext(browser, other);
    try {
      const page = await context.newPage();
      // An empty page satisfies a count of zero as happily as a rendered one,
      // so the absence is read once the catalogue's library has answered (the
      // org-wide one for the owner, each space's for a member).
      const library = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          /\/api\/(spaces\/[^/]+\/)?library(\?|$)/.test(response.url()),
      );
      await page.goto(catalogueMap);
      expect((await library).status()).toBe(200);
      await expect(libraryRow(page)).toHaveCount(0);

      const detail = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          response.url().includes(`/api/packages/agents/${scope}/${name}`),
      );
      await page.goto(at.studio(packageRest("agent", `${scope}/${name}`)));
      expect((await detail).status()).toBe(404);
    } finally {
      await context.close();
    }
  }

  // …and the personal space is not even listed to them.
  for (const other of [colleague, browserCtx.auth]) {
    const listed = await listSpaces(request, other.cookie, orgId);
    expect(listed.map((s) => s.id)).not.toContain(personalId);
  }
});
