// SPDX-License-Identifier: Apache-2.0

/**
 * Offering a package to a guest or a member, from the browser (RBAC spec §6.10): the catalogue
 * card, the package page and « Accès » are the doors; the routes are covered by
 * `apps/api/test/integration/routes/package-sharing.test.ts`.
 */

import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { chooseReachMode } from "../../helpers/reach.ts";
import { createAgent, createSpace, registerUser } from "../../helpers/seed.ts";
import { createApiClient } from "../../helpers/api-client.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";
import { openPackageSheet, sheetAction } from "../../helpers/catalogue.ts";
import { addressesOf, packageListRest, packageRest } from "../../helpers/addresses.ts";

/** The caller's own personal space id, from the listing that also repairs it. */
async function personalSpaceOf(
  request: APIRequestContext,
  cookie: string,
  orgId: string,
): Promise<string> {
  const res = await request.get("/api/spaces", { headers: { Cookie: cookie, "X-Org-Id": orgId } });
  expect(res.status()).toBe(200);
  const own = ((await res.json()).data as { id: string; personal: boolean }[]).filter(
    (space) => space.personal,
  );
  expect(own).toHaveLength(1);
  return own[0]!.id;
}

/**
 * A Découvrir card, by the package's display name: the innermost block holding both its title and
 * its access control, « Gérer l'accès… » (cards carry no role of their own).
 */
function catalogueCard(page: Page, displayName: string): Locator {
  return page
    .locator("div")
    .filter({ has: page.getByRole("link", { name: displayName, exact: true }) })
    .filter({ has: page.getByRole("button", { name: /^Gérer l'accès…/ }) })
    .last();
}

// A GUEST in their own personal space holds no `<type>:activate` grant there, yet the server lets
// the owner of a personal space activate (RBAC spec §3.6). The catalogue
// (`catalogueKinds`) reads the same verdict as every activation control, so its entry is there and
// an offered agent the guest deactivated can be switched on again from its Découvrir card. A
// personal space is not a column of the read-only « Par espace » map: the switch of its personal
// row in « Accès » (the card's « Gérer l'accès… », or the sheet's) is the door both ways.
// The index visited BEFORE the add shows the agent AFTER it in the same SPA session: the add
// invalidates the list it was absent from.
test("a guest activates an offered agent again from the catalogue card", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `guest-shared-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);
  const guest = await registerUser(request);
  const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: guest.email,
    role: "guest",
    space_assignments: [{ spaceId: browserCtx.org.defaultSpaceId, preset_role: "operator" }],
  });
  expect(invited.status(), await invited.text()).toBe(201);
  const accepted = await request.post(`/invite/${(await invited.json()).token}/accept`, {
    headers: { Cookie: guest.cookie, Origin: E2E_BASE_URL },
  });
  expect(accepted.status()).toBe(200);
  const guestSpaceId = await personalSpaceOf(request, guest.cookie, orgId);
  const shared = await apiClient.put(`/packages/${scope}/${name}/access`, {
    all_team_spaces: true,
    space_ids: [],
  });
  expect(shared.status(), await shared.text()).toBe(200);
  // The guest runs agents in the default space, so the offer reaches their personal space by
  // derivation: no activation step. They switch it off there, then add it back below.
  const guestClient = createApiClient(request, {
    cookie: guest.cookie,
    orgId,
    spaceId: guestSpaceId,
  });
  expect(
    (await guestClient.delete(`/spaces/${guestSpaceId}/packages/${scope}/${name}`)).status(),
  ).toBe(204);

  const page = await (await createAuthedContext(browser, guest)).newPage();
  try {
    const displayName = `Test Agent ${name}`;
    // The index lists what RUNS here: the switched-off placement is not on it. Visited first, in
    // the SPA session that follows, so no reload discards the cache under test.
    const indexRead = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === "/api/agents",
    );
    const index = at.studio(packageListRest("agent"), guestSpaceId);
    await page.goto(index);
    expect((await indexRead).status()).toBe(200);
    await expect(page.getByText(displayName, { exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: /^Catalogue/ }).click({ timeout: 5_000 });
    await expect(page).toHaveURL(at.catalogue("agent"));
    const card = catalogueCard(page, displayName);
    const activated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${guestSpaceId}/packages`),
    );
    // The card's « Accès » switches the guest's own space on.
    await card.getByRole("button", { name: /^Gérer l'accès…/ }).click();
    await page.getByTestId(`audience-switch-${guestSpaceId}`).click();
    await page.getByTestId("audience-submit").click();
    expect((await activated).status()).toBe(201);
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);
    await expect(card.getByRole("button", { name: /^Gérer l'accès…/ })).toHaveAccessibleName(
      /Activé dans au moins un espace/,
    );

    // « Retour » leads back to the index visited before the add, which now lists it, no reload.
    await page.getByRole("link", { name: "Retour", exact: true }).click();
    await expect(page).toHaveURL(index);
    await expect(page.getByText(displayName, { exact: true }).first()).toBeVisible();

    // Off again from the package's sheet (« Gérer l'accès… », its personal row's switch), and back on
    // from the card. Deactivating keeps the placement: switching it on again is another 201.
    await openPackageSheet(page, addressesOf(browserCtx.org), `${scope}/${name}`);
    const deactivated = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().includes(`/spaces/${guestSpaceId}/packages/${scope}/${name}`),
    );
    await sheetAction(page, "Gérer l'accès…");
    await page.getByTestId(`audience-switch-${guestSpaceId}`).click();
    await page.getByTestId("audience-submit").click();
    expect((await deactivated).status()).toBe(204);
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);

    await page.goto(at.catalogue("agent"));
    const again = catalogueCard(page, displayName);
    const reactivated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${guestSpaceId}/packages`),
    );
    await again.getByRole("button", { name: /^Gérer l'accès…/ }).click();
    await page.getByTestId(`audience-switch-${guestSpaceId}`).click();
    await page.getByTestId("audience-submit").click();
    expect((await reactivated).status()).toBe(201);
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  } finally {
    await page.context().close();
  }
});

test("a draft-only agent is published from « Accès » itself, then placed", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `unpublished-${Date.now().toString(36)}`;

  // `POST /packages/agents` mints the manifest's `0.1.0` on creation, so the
  // draft-only shape this test needs is made by deleting it again — the same
  // state an author reaches when that best-effort snapshot was skipped
  // (an incomplete manifest at creation time) and they never published since.
  await createAgent(apiClient, scope, name);
  const dropped = await apiClient.delete(`/packages/agents/${scope}/${name}/versions/0.1.0`);
  expect(dropped.status(), await dropped.text()).toBe(204);

  const destination = await createSpace(orgOnlyClient, `Recipient${Date.now().toString(36)}`);

  const page = await (await createAuthedContext(browser, browserCtx.auth)).newPage();
  try {
    await openPackageSheet(page, addressesOf(browserCtx.org), `${scope}/${name}`);
    await sheetAction(page, /Gérer l'accès…|Manage access…/);
    // Its home alone: the spaces are listed under « Espaces choisis ».
    await chooseReachMode(page, "audience-space", "chosen");
    await page.getByTestId(`audience-space-${destination.id}`).click();

    // The tick names the space in the one access write, which places the agent; it is refused
    // for want of a version, and the dialog says so in place rather than sending the author off
    // to the Versions tab.
    const access = (status: number) =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "PUT" &&
          response.url().endsWith("/access") &&
          response.status() === status,
      );
    const refused = access(409);
    await page.getByTestId("audience-submit").click();
    const refusal = await refused;
    expect(refusal.request().postDataJSON()).toEqual({
      all_team_spaces: false,
      space_ids: [destination.id],
    });
    expect((await refusal.json()).code).toBe("package_has_no_version");
    await expect(page.getByTestId("audience-needs-version")).toBeVisible();

    // One button does both, in the order that makes the second succeed.
    const published = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().includes("/versions") === true,
    );
    const placed = access(200);
    await page.getByRole("button", { name: /Publier puis réessayer|Publish, then retry/ }).click();
    expect((await published).status()).toBe(201);
    expect((await placed).request().postDataJSON()).toEqual(refusal.request().postDataJSON());
    // Saved: the dialog closes.
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  } finally {
    await page.context().close();
  }

  // The placement really exists in the destination space, switched on.
  const shares = await apiClient.get(`/packages/${scope}/${name}/shares`);
  expect(shares.status(), await shares.text()).toBe(200);
  expect(
    ((await shares.json()).data as Array<{ spaceId: string }>).map((entry) => entry.spaceId),
  ).toContain(destination.id);
  const there = await orgOnlyClient.get(`/spaces/${destination.id}/packages`);
  expect(there.status()).toBe(200);
  expect(
    ((await there.json()).data as Array<{ packageId: string; enabled?: boolean }>).find(
      (entry) => entry.packageId === `${scope}/${name}`,
    )?.enabled,
  ).toBe(true);
});

test("a non-admin builder deactivates and reactivates a team placement from the package page, and the read-only map follows", async ({
  request,
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const spaceId = browserCtx.org.defaultSpaceId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `team-offer-${Date.now().toString(36)}`;
  const author = createApiClient(request, {
    cookie: browserCtx.auth.cookie,
    orgId,
    spaceId: await personalSpaceOf(request, browserCtx.auth.cookie, orgId),
  });
  await createAgent(author, scope, name);
  const member = await registerUser(request);
  const invite = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: member.email,
    role: "guest",
    space_assignments: [{ spaceId, preset_role: "builder" }],
  });
  expect(invite.status()).toBe(201);
  expect(
    (
      await request.post(`/invite/${(await invite.json()).token}/accept`, {
        headers: { Cookie: member.cookie, Origin: E2E_BASE_URL },
      })
    ).status(),
  ).toBe(200);
  expect(
    (
      await author.post(`/packages/${scope}/${name}/shares`, {
        spaceId,
      })
    ).status(),
  ).toBe(201);
  const at = addressesOf(browserCtx.org);
  const page = await (await createAuthedContext(browser, member)).newPage();
  try {
    const displayName = `Test Agent ${name}`;
    // The « Par espace » map is read-only: one row, whose Default cell tells the state. A
    // placement shared here sits in the same list as the packages authored here, and the
    // author holds the activation grant in this space, so the share landed ON. The cell is
    // addressed by its column id (`space:<id>`), not by header text or position.
    const row = () => page.getByRole("row").filter({ hasText: displayName });
    const cell = () => row().locator(`[data-column="space:${spaceId}"]`);
    await page.goto(at.catalogue("agent", "spaces"));
    await expect(row()).toBeVisible();
    await expect(cell()).toContainText("Actif");

    // The builder deactivates from the package's sheet (« Gérer l'accès… », the space's switch):
    // the access is not theirs to change, the switch is, and the map carries no control.
    await openPackageSheet(page, addressesOf(browserCtx.org), `${scope}/${name}`);
    const deactivated = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().includes(`/spaces/${spaceId}/packages/${scope}/${name}`),
    );
    await sheetAction(page, "Gérer l'accès…");
    await page.getByTestId(`audience-switch-${spaceId}`).click();
    await page.getByTestId("audience-submit").click();
    expect((await deactivated).status()).toBe(204);
    // The save closes the dialog and puts the sheet's address back: let it land before leaving.
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);

    // The row survives — deactivating is not a removal — and its cell reads « Inactif ».
    await page.goto(at.catalogue("agent", "spaces"));
    await expect(row()).toBeVisible();
    await expect(cell()).toContainText("Inactif");

    // The page now carries the banner whose « Activer » is the door back.
    await page.goto(at.studio(packageRest("agent", `${scope}/${name}`), spaceId));
    const activated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${spaceId}/packages`),
    );
    await page.getByRole("button", { name: /^(Activer|Activate)$/ }).click();
    expect((await activated).status()).toBe(201);
    await page.goto(at.catalogue("agent", "spaces"));
    await expect(cell()).toContainText("Actif");
  } finally {
    await page.context().close();
  }
});
