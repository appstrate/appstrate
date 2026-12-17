// SPDX-License-Identifier: Apache-2.0

/**
 * The catalogue's « Par espace » view as a read-only map of placements (RBAC spec §6.8), driven
 * from the browser. Where a package runs changes in « Accès »; the map has to follow each act:
 *
 *   - ticking a package ON in a space it never reached names it in the one access write, which
 *     places it there switched on;
 *   - unticking it in « Accès », once saved, revokes the share and the cell falls back to « — »;
 *   - switching a package off at home (its switch in the sheet's « Accès ») keeps the row and everything on it;
 *   - moving the home moves the Provenance column and leaves the source space reading it.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { chooseReachMode, reachTrigger } from "../../helpers/reach.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { seedModel } from "../../helpers/models.ts";
import { openPackageSheet, openSheetAccess } from "../../helpers/catalogue.ts";
import { addressesOf, packageListRest, packageRest } from "../../helpers/addresses.ts";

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

/** A row leads to its sheet's « Accès » tab (the map's door for a reader who may change it). */
async function openAccess(page: Page, row: Locator, displayName: string) {
  await row.getByText(displayName, { exact: true }).click();
  await expect(page).toHaveURL(/#access$/);
  await page.getByTestId("audience-space-axis-trigger").waitFor();
}

/** Flips one space's access in « Accès », saves, and comes back to the map. */
async function toggleSpace(page: Page, row: Locator, displayName: string, spaceId: string) {
  await openAccess(page, row, displayName);
  // The spaces are listed under « Espaces choisis », whichever mode the package stands in.
  await chooseReachMode(page, "audience-space", "chosen");
  await page.getByTestId(`audience-space-${spaceId}`).click();
  await page.getByTestId("audience-submit").click();
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  await page.goBack();
}

test("an admin places, revokes, deactivates and moves a package from the catalog", async ({
  authedPage: page,
  apiClient,
  browserCtx,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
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

  await page.goto(at.catalogue("agent", "spaces"));
  const row = rowFor(page, displayName);
  await expect(row).toBeVisible();
  const targetCell = spaceCell(row, target.id);
  // Columns are addressed by space id, so no space name is assumed.
  const homeCell = spaceCell(row, browserCtx.org.defaultSpaceId);
  // The map is read-only: it shows where the package runs, « Accès » changes it.
  await expect(row.getByRole("switch")).toHaveCount(0);
  await expect(homeCell).toContainText("Actif");
  await expect(targetCell).not.toContainText("Actif");

  // ── One tick places it in a space it never reached, through the one access write ──
  const placed = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.url().endsWith("/access"),
  );
  await toggleSpace(page, row, displayName, target.id);
  const placement = await placed;
  expect(placement.status()).toBe(200);
  expect(placement.request().postDataJSON()).toEqual({
    all_team_spaces: false,
    space_ids: [target.id],
  });
  // The admin may activate there: the space added lands switched on.
  await expect(targetCell).toContainText("Actif");
  // The minted share is a fact on the wire, not only a cell.
  const shares = await apiClient.get(`/packages/${scope}/${name}/shares`);
  expect(shares.status()).toBe(200);
  expect(
    ((await shares.json()).data as Array<{ spaceId: string }>).map((entry) => entry.spaceId),
  ).toContain(target.id);
  expect(
    (await packagesIn(target.id)).find((p) => p.packageId === `${scope}/${name}`)?.enabled,
  ).toBe(true);

  // ── Revoking the share takes the placement away with it ──
  const revoked = page.waitForResponse(
    (response) => response.request().method() === "PUT" && response.url().endsWith("/access"),
  );
  await openAccess(page, row, displayName);
  // A tick is the access: unticking takes the share away on save.
  const targetBox = page.getByTestId(`audience-space-${target.id}`);
  await expect(targetBox).toBeChecked();
  await targetBox.click();
  await expect(targetBox).not.toBeChecked();
  await page.getByTestId("audience-submit").click();
  await page.getByRole("button", { name: "Réduire l'accès", exact: true }).click();
  expect((await revoked).status()).toBe(200);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  await page.goBack();
  // Taken away, not switched off: neither « Actif » nor « Inactif », the cell is empty again.
  await expect(targetCell).not.toContainText("Actif");
  await expect(targetCell).not.toContainText("Inactif");
  expect((await packagesIn(target.id)).map((p) => p.packageId)).not.toContain(`${scope}/${name}`);

  // ── Deactivating at home keeps the row and its settings ──
  // A model chosen for the home space is what proves it: switch the package off
  // from the catalogue, on again, and the choice is still there. Taking the
  // placement away would have taken the choice with it. « Accès » ticks the home
  // whatever its switch: a tick there is the access, not the activation.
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
  await openPackageSheet(page, addressesOf(browserCtx.org), `${scope}/${name}`);
  await openSheetAccess(page);
  const homeSwitch = page.getByTestId(`audience-switch-${browserCtx.org.defaultSpaceId}`);
  await expect(homeSwitch).toBeChecked();
  await homeSwitch.click();
  await page.getByTestId("audience-submit").click();
  expect((await deactivated).status()).toBe(204);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  // The row is still on the map, its cell now reads « Inactif ».
  await page.goto(at.catalogue("agent", "spaces"));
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
  // Nobody else uses it, so « Activer » leads to the sheet's « Accès » first, the space ticked:
  // saving it is the activation.
  await page.goto(at.studio(packageRest("agent", `${scope}/${name}`)));
  await page.getByRole("button", { name: /^(Activer|Activate)$/ }).click();
  await expect(page).toHaveURL(/#access$/);
  // Its owner alone: « Accès » lists its row only, the save switches the home on.
  await expect(reachTrigger(page, "audience-space")).toHaveAttribute("data-value", "own");
  await page.getByTestId("audience-submit").click();
  // 201 says THIS call turned it on — the status reports the state change, not
  // whether a row was created; the row never went away.
  expect((await reactivated).status()).toBe(201);
  await page.goto(at.catalogue("agent", "spaces"));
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
  // Home is now the destination, and it runs there without anybody activating it: creating a
  // package activates it at its home, and so does moving one.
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
 * state", so the same agent is still a row there, its cell reading « Inactif ».
 *
 * The detail page has to stay reachable through all of it: every READ and
 * CONFIGURE route answers 200 for an agent placed here and switched off. Only run, rerun,
 * schedule creation and bundle refuse it with `404 agent_not_active_in_space`, and the readiness
 * read reports the blockage as an error inside a 200 rather than 404-ing the panel meant to show
 * it. That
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
  const at = addressesOf(browserCtx.org);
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
  await page.goto(at.catalogue("agent", "spaces"));
  const libraryRow = rowFor(page, `Test Agent ${name}`);
  await expect(libraryRow).toBeVisible();
  await expect(spaceCell(libraryRow, browserCtx.org.defaultSpaceId)).toContainText("Inactif");

  // Waited on the LIST response, not on a heading: an absence asserted while
  // the page is still loading passes for the wrong reason.
  const indexRead = page.waitForResponse(
    (response) =>
      response.request().method() === "GET" && new URL(response.url()).pathname === "/api/agents",
  );
  await page.goto(at.studio(packageListRest("agent")));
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
  await page.goto(at.studio(packageRest("agent", `${scope}/${name}`)));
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
  // Configuration › Modèle persists only after Save.
  await page.getByRole("tab", { name: "Configuration", exact: true }).click();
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
  // Nobody uses it now, so the owner's « Activer » leads to the sheet's « Accès » first: saving it
  // is the activation.
  const activated = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/spaces/${browserCtx.org.defaultSpaceId}/packages`),
  );
  await page.getByRole("button", { name: /^(Activer|Activate)$/ }).click();
  await expect(page).toHaveURL(/#access$/);
  // Its owner alone: « Accès » lists its row only, the save switches the home on.
  await expect(reachTrigger(page, "audience-space")).toHaveAttribute("data-value", "own");
  await page.getByTestId("audience-submit").click();
  // 201: this call is what turned it on.
  expect((await activated).status()).toBe(201);
  await page.goBack();
  await expect(banner).toHaveCount(0);

  // And the index takes it back, on the same rule that dropped it.
  await page.goto(at.studio(packageListRest("agent")));
  await expect(page.getByText(`Test Agent ${name}`, { exact: true }).first()).toBeVisible();
});
