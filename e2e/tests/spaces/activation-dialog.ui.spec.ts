// SPDX-License-Identifier: Apache-2.0

/**
 * « Activation » of a package (#2608): every space holding it, each switch acting at once. Opened
 * from the Actions menu, it switches a space off and back on; opened from « Accès », it stands over
 * that dialog, whose choices it leaves alone.
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";

test("switches a package off and on in a space at once, from the menu and from « Accès »", async ({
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

  const context = await createAuthedContext(
    browser,
    browserCtx.auth,
    browserCtx.org.orgId,
    browserCtx.org.defaultSpaceId,
  );
  const page = await context.newPage();
  await page.goto(`/agents/${scope}/${name}`);
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /Gérer l'activation…|Manage activation…/ }).click();

  const dialog = page.getByRole("dialog", { name: /Activation de|Activation of/ });
  const home = dialog.getByTestId(`activation-space-${browserCtx.org.defaultSpaceId}`);
  const row = dialog.getByTestId(`activation-space-${sales.id}`);
  // The home first, both running the agent.
  await expect(dialog.getByRole("listitem").first()).toHaveAttribute(
    "data-testid",
    `activation-space-${browserCtx.org.defaultSpaceId}`,
  );
  await expect(home).toContainText(/Espace propriétaire|Owner space/);
  const toggle = dialog.getByTestId(`activation-switch-${sales.id}`);
  await expect(toggle).toBeChecked();

  const sent = (method: string, suffix: string) =>
    page.waitForResponse((r) => r.request().method() === method && r.url().endsWith(suffix));
  const off = sent("DELETE", `/spaces/${sales.id}/packages/${scope}/${name}`);
  await toggle.click();
  expect((await off).status()).toBe(204);
  await expect(toggle).not.toBeChecked();
  await expect(row).toContainText(/Désactivé|Off/);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  // « Accès » names the space that switched it off, and leads back to the switches.
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("menuitem", { name: /Gérer l'accès…|Manage access…/ }).click();
  const access = page.getByRole("dialog", { name: /Accès à|Access to/ });
  await expect(access.getByTestId("audience-switched-off")).toContainText(`Sales${stamp}`);
  await access.getByTestId("audience-manage-activation").click();
  const nested = page.getByRole("dialog", { name: /Activation de|Activation of/ });
  const on = sent("POST", `/spaces/${sales.id}/packages`);
  await nested.getByTestId(`activation-switch-${sales.id}`).click();
  expect((await on).status()).toBe(201);
  await expect(nested.getByTestId(`activation-switch-${sales.id}`)).toBeChecked();
  await page.keyboard.press("Escape");
  await expect(nested).toHaveCount(0);
  // Escape closes the top dialog alone. Back on « Accès », untouched: nothing switched off any more, nothing to save.
  await expect(access.getByTestId("audience-switched-off")).toHaveCount(0);
  await expect(access.getByTestId("audience-submit")).toBeDisabled();
  await context.close();
});
