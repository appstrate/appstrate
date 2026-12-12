// SPDX-License-Identifier: Apache-2.0

/**
 * « Accès », choosing « Espaces choisis » over « Toute l'organisation »: spaces the offer reached stay
 * ticked, running or switched off, unticking drops the switched-off one, and one `PUT …/access`
 * writes it all after the narrowing confirmation.
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { chooseReachMode } from "../../helpers/reach.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { openPackageSheet, sheetAction } from "../../helpers/catalogue.ts";

test("leaving the team axis keeps the spaces the offer reached, and one is removed at save", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const stamp = Date.now().toString(36);
  const name = `audience-${stamp}`;
  await createAgent(apiClient, scope, name);
  const running = await createSpace(orgOnlyClient, `Running${stamp}`);
  const switchedOff = await createSpace(orgOnlyClient, `Off${stamp}`);

  const offered = await apiClient.put(`/packages/${scope}/${name}/access`, {
    all_team_spaces: true,
    space_ids: [],
  });
  expect(offered.status(), await offered.text()).toBe(200);
  const off = await apiClient.delete(`/spaces/${switchedOff.id}/packages/${scope}/${name}`);
  expect(off.status(), await off.text()).toBe(204);

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  await openPackageSheet(page, addressesOf(browserCtx.org), `${scope}/${name}`);
  await sheetAction(page, /Gérer l'accès…|Manage access…/);
  // Chosen only: every space the offer reached keeps it, running or switched off.
  await chooseReachMode(page, "audience-space", "chosen");
  await expect(page.getByTestId(`audience-space-${running.id}`)).toBeChecked();
  const offBox = page.getByTestId(`audience-space-${switchedOff.id}`);
  await expect(offBox).toBeChecked();

  await offBox.click();
  await expect(offBox).not.toBeChecked();

  const sent = (method: string, suffix: string) =>
    page.waitForResponse((r) => r.request().method() === method && r.url().endsWith(suffix));
  const accessWritten = sent("PUT", "/access");
  await page.getByTestId("audience-submit").click();
  // The save drops the removed space from the reach: the confirmation names it.
  await expect(page.getByTestId("reach-narrowing-spaces")).toContainText(`Off${stamp}`);
  await page.getByRole("button", { name: "Réduire l'accès", exact: true }).click();
  expect((await accessWritten).status()).toBe(200);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  await context.close();

  // The running space kept it as its own placement, still on; the removed one holds nothing.
  const library = (await (await orgOnlyClient.get("/library")).json()) as {
    packages: { agent: { id: string; access: unknown; placements: { space_id: string }[] }[] };
  };
  const row = library.packages.agent.find((entry) => entry.id === `${scope}/${name}`);
  expect(row?.access).toEqual({
    all_team_spaces: false,
    space_ids: [running.id],
  });
  expect(row?.placements.find((p) => p.space_id === running.id)).toMatchObject({
    via: "shared",
    state: "active",
  });
  expect(row?.placements.some((p) => p.space_id === switchedOff.id)).toBe(false);
});
