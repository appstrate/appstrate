// SPDX-License-Identifier: Apache-2.0

/**
 * Activation in « Accès » (#2640): every space the package reaches has its row, the « Accès » box
 * and the « Activé » switch. Under « Toute l'organisation » the boxes are ticked and locked and the
 * switches stay live: switching a space off and saving opts it out of the offer, switching it on
 * again and saving brings it back.
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { openPackageSheet, sheetAction } from "../../helpers/catalogue.ts";
import { reachTrigger } from "../../helpers/reach.ts";

test("switches an offered package off and on in a space from « Accès », one save each", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const stamp = Date.now().toString(36);
  const name = `activation-${stamp}`;
  await createAgent(apiClient, scope, name);
  const sales = await createSpace(orgOnlyClient, `Sales${stamp}`);
  const offered = await apiClient.put(`/packages/${scope}/${name}/access`, {
    all_team_spaces: true,
    space_ids: [],
  });
  expect(offered.status(), await offered.text()).toBe(200);

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    await openPackageSheet(page, addressesOf(browserCtx.org), `${scope}/${name}`);
    const sent = (method: string, suffix: string) =>
      page.waitForResponse((r) => r.request().method() === method && r.url().endsWith(suffix));

    await sheetAction(page, /Gérer l'accès…|Manage access…/);
    const access = page.getByRole("dialog", { name: /Accès à|Access to/ });
    await expect(reachTrigger(page, "audience-space")).toHaveAttribute("data-value", "all");
    // Under the whole organization the box is the offer's: ticked and locked. The switch is live.
    const box = access.getByTestId(`audience-space-${sales.id}`);
    await expect(box).toBeChecked();
    await expect(box).toBeDisabled();
    const toggle = access.getByTestId(`audience-switch-${sales.id}`);
    await expect(toggle).toBeChecked();
    await expect(access.getByTestId("audience-submit")).toBeDisabled();

    const off = sent("DELETE", `/spaces/${sales.id}/packages/${scope}/${name}`);
    await toggle.click();
    await expect(toggle).not.toBeChecked();
    await access.getByTestId("audience-submit").click();
    expect((await off).status()).toBe(204);
    await expect(access).toHaveCount(0);
    // Sales keeps a row of its own, switched off: it opted out of the offer, which still stands.
    const listed = await orgOnlyClient.get(`/spaces/${sales.id}/packages`);
    const rows = (await listed.json()).data as Array<{ packageId: string; enabled?: boolean }>;
    expect(rows.find((row) => row.packageId === `${scope}/${name}`)?.enabled).toBe(false);

    await sheetAction(page, /Gérer l'accès…|Manage access…/);
    const again = page.getByRole("dialog", { name: /Accès à|Access to/ });
    const reopened = again.getByTestId(`audience-switch-${sales.id}`);
    await expect(reopened).not.toBeChecked();
    const on = sent("POST", `/spaces/${sales.id}/packages`);
    await reopened.click();
    await again.getByTestId("audience-submit").click();
    expect((await on).status()).toBe(201);
    await expect(again).toHaveCount(0);
  } finally {
    await context.close();
  }
});
