// SPDX-License-Identifier: Apache-2.0

/**
 * The organization catalogue's « Par espace » view as a MAP of placements,
 * driven from the browser (RBAC spec §6.8).
 *
 * `/catalogue/agent?view=spaces` is a READ-ONLY map of the three axes the model has — home,
 * share, activation: a Provenance column for the home, an « Espaces d'équipe » count, then one
 * column per TEAM space whose cell reads « Actif » (a check), « Inactif » (placed, switched
 * off) or « — » (not placed). Personal spaces are not columns, and nothing in the table
 * switches anything. Where a package runs is changed in « Accès », opened from the row's « … »
 * menu (« Gérer l'accès… ») or by the row itself: a team space's checkbox ticks (activates, sharing it there when
 * it never reached it) or unticks (deactivates, keeping the placement and its settings), and
 * « Retirer » withdraws a share once confirmed (the home move below goes through the API). So
 * the four acts below have to work, and the map has to follow each:
 *
 *   - ticking a package ON in a space it never reached shares it there and activates it;
 *   - withdrawing it from that space (« Retirer » in « Accès », then confirmed) revokes the
 *     share, and the cell falls back to « — », because a revocation takes the placement away;
 *   - unticking a package at home keeps the row and everything on it — the model chosen for
 *     that space is still there afterwards — a deactivation moves, the row does not;
 *   - moving the home moves the Provenance column and leaves the source space reading a
 *     package it no longer homes.
 *
 * What a route test cannot show is that these four sit on one screen and that the caches they
 * invalidate agree afterwards.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { seedModel } from "../../helpers/models.ts";

/** The catalogue row for one package, whatever its provenance. */
function rowFor(page: Page, displayName: string) {
  return page.getByRole("row").filter({ hasText: displayName });
}

/**
 * The map cell of one TEAM space on a row. Located by the column id the table stamps on its cells
 * (`data-column="space:<id>"`), not by header position or text: the header of the working space
 * carries an « ici » pill, and the column order follows the reader's spaces.
 */
function spaceCell(row: Locator, spaceId: string) {
  return row.locator(`[data-column="space:${spaceId}"]`);
}

/** The « Accès » dialog of a row: on the map a row opens it for a reader who may change it. */
async function openAccess(page: Page, row: Locator, displayName: string) {
  await row.getByRole("button", { name: displayName, exact: true }).click();
  const dialog = page.getByRole("dialog", { name: /Accès à|Access to/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("an admin places, revokes, deactivates and moves a package from the catalog", async ({
  authedPage: page,
  apiClient,
  browserCtx,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `catalog-${Date.now().toString(36)}`;
  const displayName = `Test Agent ${name}`;
  // The agent is authored in the organization's default space — its home, and
  // the space whose `agents:share` the admin holds.
  await createAgent(apiClient, scope, name);
  const target = await createSpace(orgOnlyClient, `Target ${Date.now().toString(36)}`);

  const packagesIn = async (spaceId: string) => {
    const res = await orgOnlyClient.get(`/spaces/${spaceId}/packages`);
    expect(res.status()).toBe(200);
    return (await res.json()).data as Array<{
      packageId: string;
      enabled?: boolean;
      modelId?: string | null;
    }>;
  };

  await page.goto("/catalogue/agent?view=spaces");
  const row = rowFor(page, displayName);
  await expect(row).toBeVisible();
  const targetCell = spaceCell(row, target.id);
  // Columns are addressed by space id, so no space name is assumed.
  const homeCell = spaceCell(row, browserCtx.org.defaultSpaceId);
  // The map is read-only: it shows where the package runs, « Accès » changes it.
  await expect(row.getByRole("switch")).toHaveCount(0);
  await expect(homeCell).toContainText("Actif");
  await expect(targetCell).not.toContainText("Actif");

  // ── One tick places it in a space it never reached ──
  const activated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/spaces/${target.id}/packages`),
  );
  await openAccess(page, row, displayName);
  await page.getByTestId(`audience-space-${target.id}`).click();
  await page.getByTestId("audience-submit").click();
  expect((await activated).status()).toBe(201);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  await expect(targetCell).toContainText("Actif");
  // The share it minted is a fact on the wire, not only a cell: « Accès » now
  // offers to withdraw it from the destination.
  const shares = await apiClient.get(`/packages/${scope}/${name}/shares`);
  expect(shares.status()).toBe(200);
  expect(
    ((await shares.json()).data as Array<{ spaceId: string }>).map((entry) => entry.spaceId),
  ).toContain(target.id);
  expect((await packagesIn(target.id)).map((p) => p.packageId)).toContain(`${scope}/${name}`);

  // ── Revoking the share takes the placement away with it ──
  const revoked = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" && response.url().includes(`/shares/${target.id}`),
  );
  await openAccess(page, row, displayName);
  // A share is withdrawn space by space in the dialog, not from a menu entry per space: unticking
  // would only switch it off there, « Retirer » takes it away once confirmed.
  await expect(page.getByTestId(`audience-space-${target.id}`)).toBeChecked();
  await page.getByTestId(`audience-remove-${target.id}`).click();
  await page.getByRole("button", { name: "Retirer", exact: true }).last().click();
  await expect(page.getByTestId(`audience-remove-${target.id}`)).toHaveText("Annuler");
  await page.getByTestId("audience-submit").click();
  expect((await revoked).status()).toBe(204);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  // Taken away, not switched off: neither « Actif » nor « Inactif », the cell is empty again.
  await expect(targetCell).not.toContainText("Actif");
  await expect(targetCell).not.toContainText("Inactif");
  expect((await packagesIn(target.id)).map((p) => p.packageId)).not.toContain(`${scope}/${name}`);

  // ── Deactivating at home keeps the row and its settings ──
  // A model chosen for the home space is what proves it: untick the package
  // in « Accès », tick it again, and the choice is still there. Taking the
  // placement away would have taken the choice with it.
  const { id: modelId } = await seedModel(apiClient);
  const configured = await apiClient.patch(
    `/spaces/${browserCtx.org.defaultSpaceId}/packages/${scope}/${name}`,
    { modelId },
  );
  expect(configured.status(), await configured.text()).toBe(200);

  const deactivated = page.waitForResponse(
    (response) =>
      response.request().method() === "DELETE" &&
      response.url().includes(`/spaces/${browserCtx.org.defaultSpaceId}/packages/${scope}/${name}`),
  );
  await openAccess(page, row, displayName);
  await page.getByTestId(`audience-space-${browserCtx.org.defaultSpaceId}`).click();
  await page.getByTestId("audience-submit").click();
  expect((await deactivated).status()).toBe(204);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  // The row is still on the map, its cell now reads « Inactif ».
  await expect(row).toBeVisible();
  await expect(homeCell).toContainText("Inactif");
  const offRow = (await packagesIn(browserCtx.org.defaultSpaceId)).find(
    (p) => p.packageId === `${scope}/${name}`,
  );
  expect(offRow, "the placement survives its own deactivation").toBeDefined();
  expect(offRow?.enabled).toBe(false);
  expect(offRow?.modelId).toBe(modelId);

  const reactivated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/spaces/${browserCtx.org.defaultSpaceId}/packages`),
  );
  await openAccess(page, row, displayName);
  await page.getByTestId(`audience-space-${browserCtx.org.defaultSpaceId}`).click();
  await page.getByTestId("audience-submit").click();
  // 201 says THIS call turned it on — the status reports the state change, not
  // whether a row was created; the row never went away.
  expect((await reactivated).status()).toBe(201);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  await expect(homeCell).toContainText("Actif");
  // And the settings the row carried came back with it, which is what makes
  // deactivation a state change and not a removal.
  expect(
    (await packagesIn(browserCtx.org.defaultSpaceId)).find(
      (p) => p.packageId === `${scope}/${name}`,
    )?.modelId,
  ).toBe(modelId);
  // Asking again changes nothing, and says so: 200, no state change.
  const alreadyOn = await apiClient.post(`/spaces/${browserCtx.org.defaultSpaceId}/packages`, {
    packageId: `${scope}/${name}`,
  });
  expect(alreadyOn.status(), await alreadyOn.text()).toBe(200);

  // ── Moving the home activates the destination and leaves a share behind ──
  const moved = await apiClient.put(`/packages/${scope}/${name}/home`, {
    home_space_id: target.id,
  });
  expect(moved.status(), await moved.text()).toBe(200);
  await page.reload();
  const movedRow = rowFor(page, displayName);
  // Home is now the destination (the Provenance cell says so), and it runs
  // there without anybody activating it: creating a package activates it at its
  // home, and so does moving one.
  // Every team space has a column of its own, so only the Provenance cell
  // itself tells a moved home from an unmoved one.
  await expect(movedRow.locator('[data-column="origin"]')).toContainText(target.name);
  expect(
    (await packagesIn(target.id)).find((p) => p.packageId === `${scope}/${name}`)?.enabled,
  ).toBe(true);
  // And the space it came from keeps reading it, through the share the move
  // minted — with its own row, still carrying the model chosen back then.
  expect(
    (await packagesIn(browserCtx.org.defaultSpaceId)).find(
      (p) => p.packageId === `${scope}/${name}`,
    )?.modelId,
  ).toBe(modelId);
});

/**
 * The page that repairs a switched-off agent is the page that must open — and
 * the two lists that must disagree about it.
 *
 * Deactivating is reversible and ordinary, so it has to be legible in exactly
 * one place. The INDEX answers "what can I run here", so a switched-off agent
 * leaves it entirely: no greyed card, no badge, nothing to misread. The
 * catalogue's « Par espace » view answers "what is placed here, and in what
 * state", so the same agent is still a row there, its cell reading « Inactif » (RBAC spec
 * §6.8/§6.9).
 *
 * The detail page has to stay reachable through all of it: every READ and
 * CONFIGURE route answers 200 for an agent placed here and switched off (only
 * run, rerun, schedule creation and bundle refuse it with
 * `404 agent_not_active_in_space`), and the readiness read reports the blockage
 * as an error inside a 200 rather than 404-ing the panel meant to show it. That
 * matters because the SPA's client THROWS on any non-2xx: one 404 on
 * `GET …/model` or `GET …/connection-readiness` and the detail page loses the
 * model editor and the connections panel — on exactly the screen that carries
 * the activation back.
 */
test("a switched-off agent leaves the index, stays in the library, and is switched back on from its page", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `offpage-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);

  // A model has to EXIST for the model editor to render at all, so the agent
  // being off is the only thing left that could hide it.
  await seedModel(apiClient);

  // ── Switched off, through the one door that does it ──
  const off = await apiClient.delete(
    `/spaces/${browserCtx.org.defaultSpaceId}/packages/${scope}/${name}`,
  );
  expect(off.status(), await off.text()).toBe(204);

  // ── Still in the library, off the index ──
  // Two questions, two pages. The catalogue is the placement map, so the row is
  // there, its cell reading « Inactif »; the index is the ACTIVE set, so the row is gone
  // — not greyed, gone.
  await page.goto("/catalogue/agent?view=spaces");
  const libraryRow = rowFor(page, `Test Agent ${name}`);
  await expect(libraryRow).toBeVisible();
  await expect(spaceCell(libraryRow, browserCtx.org.defaultSpaceId)).toContainText("Inactif");

  // Waited on the LIST response, not on a heading: an absence asserted while
  // the page is still loading passes for the wrong reason.
  const indexRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === "/api/agents",
  );
  await page.goto("/agents");
  expect((await indexRead).status()).toBe(200);
  await expect(page.getByText(`Test Agent ${name}`, { exact: true })).toHaveCount(0);

  // ── The detail page opens, and its two reads answer 200 ──
  const modelRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      response.url().includes(`/agents/${scope}/${name}/model`),
  );
  const readinessRead = page.waitForResponse((response) =>
    response.url().includes(`/agents/${scope}/${name}/connection-readiness`),
  );
  await page.goto(`/agents/${scope}/${name}`);
  expect((await modelRead).status(), "GET …/model on a switched-off agent").toBe(200);
  expect((await readinessRead).status(), "GET …/connection-readiness on a switched-off agent").toBe(
    200,
  );

  // One line of state, and the cure beside it — nothing to justify, since the
  // reader got here from the library or from a link they kept.
  const banner = page.getByText(/Désactivé dans cet espace|Switched off in this space/);
  await expect(banner).toBeVisible();

  // ── Configured while off: choosing a model is a read-write on the placement,
  //    not a run, so the route takes it ──
  // Paramètres › Modèle persists only after Save.
  await page.getByRole("tab", { name: "Paramètres", exact: true }).click();
  await page.getByRole("link", { name: "Modèle", exact: true }).click();
  const modelWrite = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      response.url().includes(`/agents/${scope}/${name}/model`),
  );
  await page
    .getByRole("combobox")
    .filter({ hasText: /^Par défaut \(Moyen\)$/ })
    .click();
  await page.getByRole("option", { name: "Élevé", exact: true }).click();
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  expect((await modelWrite).status(), "PATCH …/model on a switched-off agent").toBe(200);

  // ── Switched back on from the banner itself ──
  // Nobody uses it now, so the owner's « Activer » asks the audience first: « Accès » opens with
  // this space ticked, and saving it is the activation.
  const activated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/spaces/${browserCtx.org.defaultSpaceId}/packages`),
  );
  await page.getByRole("button", { name: /^(Activer|Activate)$/ }).click();
  const access = page.getByRole("dialog", { name: /Accès à|Access to/ });
  await expect(access.getByTestId(`audience-space-${browserCtx.org.defaultSpaceId}`)).toBeChecked();
  await access.getByTestId("audience-submit").click();
  // 201: this call is what turned it on.
  expect((await activated).status()).toBe(201);
  await expect(banner).toHaveCount(0);

  // And the index takes it back, on the same rule that dropped it.
  await page.goto("/agents");
  await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
});
