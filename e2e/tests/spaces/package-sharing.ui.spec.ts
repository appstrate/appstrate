// SPDX-License-Identifier: Apache-2.0

/**
 * Offering a package to a guest, end to end (RBAC spec §6.10).
 *
 * An administrator offers an agent to the whole organization, which places and
 * activates it in every space, the personal space of a guest — an external
 * identity with no reach into any space — included. The guest deactivates it
 * there, finds it absent from their space's index, and activates it again
 * with the same `POST /api/spaces/{id}/packages` an admin uses from the
 * library, because there is only one door. Only then does the platform let
 * them launch it, and the administrator still cannot see inside that space.
 *
 * What the recipient then runs is the author's LATEST published version, not a
 * frozen copy and never the draft: the tail of this test publishes a second
 * version and reads it back off the next run the guest starts. The launch is
 * asserted on the created run resource (its `version_ref`) rather than on a
 * terminal status: the org gets a model so the launch reaches the run row, and
 * nothing here reaches the provider — the run fails in the background.
 */

import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace, registerUser, type AuthResult } from "../../helpers/seed.ts";
import { createApiClient } from "../../helpers/api-client.ts";
import { seedModel } from "../../helpers/models.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";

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
 * A Découvrir card, by the package's display name: the innermost block holding
 * both its title and its add slot, « Ajouter » or « Ajouté » (cards carry no role of their own),
 * so the same locator holds before and after the click.
 */
function catalogueCard(page: Page, displayName: string): Locator {
  return page
    .locator("div")
    .filter({ has: page.getByRole("button", { name: displayName, exact: true }) })
    .filter({ hasText: /Ajout/ })
    .last();
}

test("an admin offers an agent to the organization, a guest adds it to their space and may then run it", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `shared-${Date.now().toString(36)}`;

  // The agent lives in the organization's default space — its home, and where
  // the sharing authority (`agents:share`) is held. Away from its home a
  // package runs its latest published version and nothing else, so an offer of
  // a package with nothing published is an offer of nothing (409
  // `package_has_no_version`): `POST /packages/agents` already mints the
  // manifest's `0.1.0` (`createVersionSafe`), so republishing it here would be
  // a 409 `no_changes`, not a second version.
  await createAgent(apiClient, scope, name);

  // A launch resolves a model BEFORE it creates the run row (400
  // `model_not_configured` otherwise), and this test reads `version_ref` off
  // that row. Nothing here reaches the provider: the run is accepted and then
  // fails in the background, which is all the version assertions need.
  await seedModel(apiClient);

  // A GUEST: invited for exactly one thing, with no space assignment.
  const guest: AuthResult = await registerUser(request, {
    name: `Guest ${Date.now().toString(36)}`,
  });
  const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: guest.email,
    role: "guest",
    space_assignments: [],
  });
  expect(invited.status(), await invited.text()).toBe(201);
  const accepted = await request.post(`/invite/${(await invited.json()).token}/accept`, {
    headers: { Cookie: guest.cookie, Origin: E2E_BASE_URL },
  });
  expect(accepted.status()).toBe(200);

  const guestSpaceId = await personalSpaceOf(request, guest.cookie, orgId);
  const guestClient = createApiClient(request, {
    cookie: guest.cookie,
    orgId,
    spaceId: guestSpaceId,
  });

  // Before the offer the guest cannot even see it.
  expect((await guestClient.get(`/packages/agents/${scope}/${name}`)).status()).toBe(404);

  // ── The admin offers it to the organization ──
  // A personal space receives a package only through the offer, which places
  // AND activates it in every space it reaches. The guest deactivates it in
  // their own space: the one way an offered package is placed there and off.
  const offered = await apiClient.put(`/packages/${scope}/${name}/org-offer`, {
    personal_spaces: "all",
    all_team_spaces: true,
  });
  expect(offered.status(), await offered.text()).toBe(201);
  expect(
    (await guestClient.delete(`/spaces/${guestSpaceId}/packages/${scope}/${name}`)).status(),
  ).toBe(204);

  // ── The guest finds it and activates it again in their own space ──
  // It is READABLE now, and not runnable: a placement switched off
  // runs nowhere. No `?version=` selector anywhere in this test but the
  // negative control below — an omitted selector is what resolves the latest
  // published version.
  expect((await guestClient.get(`/packages/agents/${scope}/${name}`)).status()).toBe(200);
  expect((await guestClient.post(`/agents/${scope}/${name}/run`, {})).status()).toBe(404);

  const guestPage = await (
    await createAuthedContext(browser, guest, orgId, guestSpaceId)
  ).newPage();
  try {
    // The organization library answers every member, graded by what they read.
    expect((await guestClient.get("/library")).status()).toBe(200);

    // The index lists what RUNS here, and a placement switched off runs nowhere
    // — so it is not on it. The absence is read after the list response lands,
    // not against a loading page.
    const indexRead = guestPage.waitForResponse(
      (response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === "/api/agents",
    );
    await guestPage.goto("/agents");
    expect((await indexRead).status()).toBe(200);
    await expect(guestPage.getByText(`Test Agent ${name}`, { exact: true })).toHaveCount(0);

    // THE door is `POST /api/spaces/{id}/packages`, the same route the
    // catalogue's « Ajouter » card and « Accès » dialog call for a team space. A guest holds no
    // `agents:configure` anywhere; owning the space is the authorization (RBAC
    // spec §3.6). The door is driven over the API here; the guest test further
    // down activates the same kind of placement from the catalogue card.
    const activated = await guestClient.post(`/spaces/${guestSpaceId}/packages`, {
      packageId: `${scope}/${name}`,
    });
    expect(activated.status(), await activated.text()).toBe(201);

    // Off again, and back on. Deactivating keeps the placement and its
    // settings; the status reports the STATE CHANGE, so switching it back on is
    // another 201 and only an already-on package answers 200.
    const deactivated = await guestClient.delete(
      `/spaces/${guestSpaceId}/packages/${scope}/${name}`,
    );
    expect(deactivated.status(), await deactivated.text()).toBe(204);
    expect((await guestClient.post(`/agents/${scope}/${name}/run`, {})).status()).toBe(404);

    const reactivated = await guestClient.post(`/spaces/${guestSpaceId}/packages`, {
      packageId: `${scope}/${name}`,
    });
    expect(reactivated.status(), await reactivated.text()).toBe(201);
  } finally {
    await guestPage.context().close();
  }

  // Active in the guest's own space, and the run route no longer refuses them:
  // the execution gate is the activation, which is now theirs.
  const placed = await guestClient.get(`/spaces/${guestSpaceId}/packages`);
  expect(placed.status()).toBe(200);
  expect(
    ((await placed.json()).data as { packageId: string }[]).map((row) => row.packageId),
  ).toContain(`${scope}/${name}`);
  const firstRun = await guestClient.post(`/agents/${scope}/${name}/run`, {});
  expect(firstRun.status(), await firstRun.text()).toBe(201);
  expect((await firstRun.json()).version_ref).toBe("0.1.0");

  // The negative control the pin concealed: the draft is the author's working
  // copy. Activating the package in your space does not make it yours to run —
  // this exact call answered 404 before the share, and the moment it stopped
  // doing so it would have executed the admin's uncommitted bytes.
  const guestDraft = await guestClient.post(`/agents/${scope}/${name}/run?version=draft`, {});
  expect(guestDraft.status(), await guestDraft.text()).toBe(403);
  expect((await guestDraft.json()).code).toBe("draft_not_writable");

  // The author ships a fix — a changed prompt, published as the next version
  // (the same content under a new number is `409 no_changes`). Nobody accepts
  // anything again, nobody re-pins: the next run the guest starts carries it.
  const draft = await apiClient.get(`/packages/agents/${scope}/${name}`);
  expect(draft.status(), await draft.text()).toBe(200);
  const fixed = await apiClient.patch(
    `/packages/agents/${scope}/${name}`,
    { content: "Fixed prompt." },
    { "If-Match": draft.headers()["etag"]! },
  );
  expect(fixed.status(), await fixed.text()).toBe(200);
  const republished = await apiClient.post(`/packages/agents/${scope}/${name}/versions`, {
    version: "0.2.0",
  });
  expect(republished.status(), await republished.text()).toBe(201);
  const secondRun = await guestClient.post(`/agents/${scope}/${name}/run`, {});
  expect(secondRun.status(), await secondRun.text()).toBe(201);
  expect((await secondRun.json()).version_ref).toBe("0.2.0");

  // ── And the admin sees nothing of what happens in there ──
  // Two runs exist by now, both in the guest's personal space; the admin's own
  // listing of the agent they authored still shows none of them.
  const adminSpaceProbe = await request.get(`/api/spaces/${guestSpaceId}`, {
    headers: { Cookie: browserCtx.auth.cookie, "X-Org-Id": orgId },
  });
  expect(adminSpaceProbe.status()).toBe(404);
  const adminRuns = await apiClient.get(`/agents/${scope}/${name}/runs`);
  expect(adminRuns.status()).toBe(200);
  expect((await adminRuns.json()).data ?? []).toHaveLength(0);
});

/**
 * An offered agent the member switched off is switched back on from the catalogue,
 * and the index follows.
 *
 * The offer activates the agent in the member's personal space, and the member
 * switches it off there: placed, readable, not running. The member no longer
 * meets it on the index — that page is the active set — so the catalogue is
 * where they find it and switch it back on. What this drives from the browser, and no route test can, is the cache
 * seam behind that split: the index visited BEFORE the activation must show the
 * agent AFTER it, in the same SPA session, because the activation invalidates
 * the list it was absent from.
 */
test("an offered agent switched off is switched back on from the catalogue and lands on an already visited index", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `shared-off-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);
  const member = await registerUser(request);
  const invite = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: member.email,
    role: "member",
  });
  expect(invite.status()).toBe(201);
  const joined = await request.post(`/invite/${(await invite.json()).token}/accept`, {
    headers: { Cookie: member.cookie, Origin: E2E_BASE_URL },
  });
  expect(joined.status()).toBe(200);
  const personalId = await personalSpaceOf(request, member.cookie, orgId);
  const shared = await apiClient.put(`/packages/${scope}/${name}/org-offer`, {
    personal_spaces: "all",
    all_team_spaces: true,
  });
  expect(shared.status(), await shared.text()).toBe(201);

  // The offer activates the member's space; the member deactivates it there.
  const memberClient = createApiClient(request, {
    cookie: member.cookie,
    orgId,
    spaceId: personalId,
  });
  expect(
    (await memberClient.delete(`/spaces/${personalId}/packages/${scope}/${name}`)).status(),
  ).toBe(204);
  const placed = await memberClient.get(`/spaces/${personalId}/packages`);
  expect(placed.status()).toBe(200);
  expect(
    ((await placed.json()).data as { packageId: string; enabled?: boolean }[]).find(
      (row) => row.packageId === `${scope}/${name}` && row.enabled,
    ),
  ).toBeUndefined();

  const page = await (await createAuthedContext(browser, member, orgId, personalId)).newPage();
  try {
    // The index is visited FIRST and is empty of it: a switched-off placement
    // runs nowhere, so nothing on this page shows it.
    const indexRead = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" && new URL(response.url()).pathname === "/api/agents",
    );
    await page.goto("/agents");
    expect((await indexRead).status()).toBe(200);
    await expect(page.getByText(`Test Agent ${name}`, { exact: true })).toHaveCount(0);

    // Stay in one SPA session from here: a reload would discard the cache
    // under test. The sidebar opens the catalogue, whose card adds it here in one click.
    await page.getByRole("link", { name: /^Catalogue/ }).click();
    const card = catalogueCard(page, `Test Agent ${name}`);
    const activated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${personalId}/packages`),
    );
    await card.getByRole("button", { name: "Ajouter", exact: true }).click();
    // 201: this call is what switched the existing placement on.
    expect((await activated).status()).toBe(201);

    // And now it is on the index that was visited before any of this — without
    // a reload, because the activation invalidates that very list.
    await page.getByRole("button", { name: "Fermer", exact: true }).click();
    await page.locator('a[href="/agents"]').first().click();
    await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
  } finally {
    await page.context().close();
  }
});

// A GUEST in their own personal space holds no `<type>:activate` grant there, yet the server lets
// the owner of a personal space activate (RBAC spec §3.6, and the API test above). The catalogue
// (`catalogueKinds`) reads the same verdict as every activation control, so its entry is there and
// an offered agent the guest deactivated can be added back from its Découvrir card. A personal
// space is not a column of the read-only « Par espace » map: the card's « Ajouter » is the
// activation door, and the package's own page (Actions › « Désactiver ») the deactivation door.
// Members hold the grant (the test before).
test("a guest activates an offered agent again from the catalogue card", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `guest-shared-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);
  const guest = await registerUser(request);
  const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: guest.email,
    role: "guest",
    space_assignments: [],
  });
  expect(invited.status(), await invited.text()).toBe(201);
  const accepted = await request.post(`/invite/${(await invited.json()).token}/accept`, {
    headers: { Cookie: guest.cookie, Origin: E2E_BASE_URL },
  });
  expect(accepted.status()).toBe(200);
  const guestSpaceId = await personalSpaceOf(request, guest.cookie, orgId);
  const shared = await apiClient.put(`/packages/${scope}/${name}/org-offer`, {
    personal_spaces: "all",
    all_team_spaces: true,
  });
  expect(shared.status(), await shared.text()).toBe(201);
  // The offer activates the guest's space; the guest deactivates it there, then adds it back below.
  const guestClient = createApiClient(request, {
    cookie: guest.cookie,
    orgId,
    spaceId: guestSpaceId,
  });
  expect(
    (await guestClient.delete(`/spaces/${guestSpaceId}/packages/${scope}/${name}`)).status(),
  ).toBe(204);

  const page = await (await createAuthedContext(browser, guest, orgId, guestSpaceId)).newPage();
  try {
    const displayName = `Test Agent ${name}`;
    await page.goto("/agents");
    await page.getByRole("link", { name: /^Catalogue/ }).click({ timeout: 5_000 });
    const card = catalogueCard(page, displayName);
    const activated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${guestSpaceId}/packages`),
    );
    await card.getByRole("button", { name: "Ajouter", exact: true }).click();
    expect((await activated).status()).toBe(201);
    await expect(card.getByText("Ajouté", { exact: true })).toBeVisible();

    // Off again from the package's own page (Actions › « Désactiver », confirmed), and back on
    // from the card. Deactivating keeps the placement: the card offers « Ajouter » again, and
    // adding it back is another 201.
    await page.goto(`/agents/${scope}/${name}`);
    const deactivated = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().includes(`/spaces/${guestSpaceId}/packages/${scope}/${name}`),
    );
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Désactiver", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Désactiver", exact: true })
      .click();
    expect((await deactivated).status()).toBe(204);

    await page.goto("/catalogue/agent");
    const again = catalogueCard(page, displayName);
    const reactivated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${guestSpaceId}/packages`),
    );
    await again.getByRole("button", { name: "Ajouter", exact: true }).click();
    expect((await reactivated).status()).toBe(201);
    await expect(again.getByText("Ajouté", { exact: true })).toBeVisible();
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
  const orgId = browserCtx.org.orgId;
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

  const page = await (
    await createAuthedContext(browser, browserCtx.auth, orgId, browserCtx.org.defaultSpaceId)
  ).newPage();
  try {
    await page.goto(`/agents/${scope}/${name}`);
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: /Gérer l'accès…|Manage access…/ }).click();
    await page.getByTestId(`audience-space-${destination.id}`).click();

    // The admin may activate there, so the tick goes through the activation door, which places
    // the agent; it is refused for want of a version, and the dialog says so in place rather
    // than sending the author off to the Versions tab.
    const refused = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${destination.id}/packages`),
    );
    await page.getByTestId("audience-submit").click();
    expect((await refused).status()).toBe(409);
    await expect(page.getByTestId("audience-needs-version")).toBeVisible();

    // One button does both, in the order that makes the second succeed.
    const published = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().includes("/versions") === true,
    );
    const placed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${destination.id}/packages`) &&
        response.status() === 201,
    );
    await page.getByRole("button", { name: /Publier puis réessayer|Publish, then retry/ }).click();
    expect((await published).status()).toBe(201);
    expect((await placed).status()).toBe(201);
    await expect(page.getByTestId("audience-needs-version")).toHaveCount(0);
  } finally {
    await page.context().close();
  }

  // The placement really exists in the destination space.
  const shares = await apiClient.get(`/packages/${scope}/${name}/shares`);
  expect(shares.status(), await shares.text()).toBe(200);
  expect(
    ((await shares.json()).data as Array<{ spaceId: string }>).map((entry) => entry.spaceId),
  ).toContain(destination.id);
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
  const page = await (await createAuthedContext(browser, member, orgId, spaceId)).newPage();
  try {
    const displayName = `Test Agent ${name}`;
    // The « Par espace » map is read-only: one row, whose Default cell tells the state. A
    // placement shared here sits in the same list as the packages authored here, and the
    // author holds the activation grant in this space, so the share landed ON. The cell is
    // addressed by its column id (`space:<id>`), not by header text or position.
    const row = () => page.getByRole("row").filter({ hasText: displayName });
    const cell = () => row().locator(`[data-column="space:${spaceId}"]`);
    await page.goto("/catalogue/agent?view=spaces");
    await expect(row()).toBeVisible();
    await expect(cell()).toContainText("Actif");

    // The builder deactivates from the package's own page (Actions › « Désactiver », confirmed):
    // « Accès » may not be theirs to open, and the map carries no control.
    await page.goto(`/agents/${scope}/${name}`);
    const deactivated = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().includes(`/spaces/${spaceId}/packages/${scope}/${name}`),
    );
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Désactiver", exact: true }).click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Désactiver", exact: true })
      .click();
    expect((await deactivated).status()).toBe(204);

    // The row survives — deactivating is not a removal — and its cell reads « Inactif ».
    await page.goto("/catalogue/agent?view=spaces");
    await expect(row()).toBeVisible();
    await expect(cell()).toContainText("Inactif");

    // The page now carries the banner whose « Activer » is the door back.
    await page.goto(`/agents/${scope}/${name}`);
    const activated = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/spaces/${spaceId}/packages`),
    );
    await page.getByRole("button", { name: /^(Activer|Activate)$/ }).click();
    expect((await activated).status()).toBe(201);
    await page.goto("/catalogue/agent?view=spaces");
    await expect(cell()).toContainText("Actif");
  } finally {
    await page.context().close();
  }
});
