// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui peut utiliser », unticking « Tous les espaces d'équipe ». The offer reached every team
 * space; one space runs the agent through it, another switched it off. Unticking keeps both as
 * they stand (the server turns the offer's placements into the spaces' own, in the same `PUT`),
 * « Retirer » takes the switched-off one away after the offer, and the personal radio group
 * widens the personal axis in the same save.
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";

test("unticking every team space keeps the spaces the offer reached, and one is removed at save", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `audience-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);
  const running = await createSpace(orgOnlyClient, `Running${Date.now().toString(36)}`);
  const switchedOff = await createSpace(orgOnlyClient, `Off${Date.now().toString(36)}`);

  const offered = await apiClient.put(`/packages/${scope}/${name}/org-offer`, {
    personal_spaces: "admins",
    all_team_spaces: true,
  });
  expect(offered.status(), await offered.text()).toBe(201);
  const off = await apiClient.delete(`/spaces/${switchedOff.id}/packages/${scope}/${name}`);
  expect(off.status(), await off.text()).toBe(204);

  const page = await (
    await createAuthedContext(browser, browserCtx.auth, orgId, browserCtx.org.defaultSpaceId)
  ).newPage();
  try {
    await page.goto(`/agents/${scope}/${name}`);
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: /Qui peut l'utiliser|Who can use it/ }).click();
    const dialog = page.getByRole("dialog");

    // The personal axis is one radio group: « Tous les membres » checks it, the rest unchecks.
    await dialog.getByText("Tous les membres", { exact: true }).click();
    await expect(dialog.getByRole("radio", { name: "Tous les membres" })).toBeChecked();
    await expect(dialog.getByRole("radio", { name: "Les administrateurs" })).not.toBeChecked();

    // Unticked: every space stays as the offer left it, running or switched off.
    await page.getByTestId("audience-space-all").click();
    await expect(page.getByTestId(`audience-space-${running.id}`)).toBeChecked();
    await expect(page.getByTestId(`audience-space-${switchedOff.id}`)).not.toBeChecked();

    await page.getByTestId(`audience-remove-${switchedOff.id}`).click();
    await page.getByRole("button", { name: "Retirer", exact: true }).last().click();
    await expect(page.getByTestId(`audience-remove-${switchedOff.id}`)).toHaveText("Annuler");

    const offerWritten = page.waitForResponse(
      (response) => response.request().method() === "PUT" && response.url().endsWith("/org-offer"),
    );
    const removed = page.waitForResponse(
      (response) =>
        response.request().method() === "DELETE" &&
        response.url().endsWith(`/shares/${switchedOff.id}`),
    );
    await page.getByTestId("audience-submit").click();
    expect((await offerWritten).status()).toBe(200);
    expect((await removed).status()).toBe(204);
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  } finally {
    await page.context().close();
  }

  // The running space kept it as its own placement, still on; the removed one holds nothing.
  const library = await orgOnlyClient.get("/library");
  expect(library.status()).toBe(200);
  const row = (
    (await library.json()) as {
      packages: {
        agent: {
          id: string;
          org_offer: unknown;
          placements: { space_id: string; via: string; state: string }[];
        }[];
      };
    }
  ).packages.agent.find((entry) => entry.id === `${scope}/${name}`);
  expect(row?.org_offer).toEqual({ personal_spaces: "all", all_team_spaces: false });
  expect(row?.placements.find((p) => p.space_id === running.id)).toMatchObject({
    via: "shared",
    state: "active",
  });
  expect(row?.placements.some((p) => p.space_id === switchedOff.id)).toBe(false);
});
