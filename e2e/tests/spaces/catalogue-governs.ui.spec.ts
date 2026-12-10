// SPDX-License-Identifier: Apache-2.0

/**
 * Where a package goes is the catalogue's (#2611). Its page governs nothing: no « Gérer l'accès… »
 * in its Actions menu, the audience read-only. « Gérer dans le catalogue » opens the package's
 * sheet, whose « Accès » switches it off in a space and moves its home (#2640).
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { sheetAction } from "../../helpers/catalogue.ts";

test("a package page leads to the catalogue, which switches it off and moves its home", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const stamp = Date.now().toString(36);
  const name = `governs-${stamp}`;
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
  try {
    await page.goto(`/agents/${scope}/${name}`);

    // The page's menu: what the agent does, nothing about where it goes.
    await page.getByRole("button", { name: "Actions", exact: true }).first().click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem").first()).toBeVisible();
    await expect(menu.getByRole("menuitem", { name: /Gérer l'accès…|Manage access…/ })).toHaveCount(
      0,
    );
    await page.keyboard.press("Escape");

    // The audience, read-only, and the way to the catalogue.
    const audience = page.getByTestId("package-audience-row");
    await expect(audience).toBeVisible();
    await expect(audience.getByRole("button")).toHaveCount(0);
    await page
      .getByRole("link", { name: /Gérer dans le catalogue|Manage in the catalogue/ })
      .click();
    await expect(page).toHaveURL(/\/catalogue\/agent\?.*package=/);

    // Switched off in Sales from the sheet's « Accès ».
    const accessDialog = () => page.getByRole("dialog", { name: /Accès à|Access to/ });
    await sheetAction(page, /Gérer l'accès…|Manage access…/);
    const activation = accessDialog();
    const toggle = activation.getByTestId(`audience-switch-${sales.id}`);
    await expect(toggle).toBeChecked();
    const off = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        r.url().endsWith(`/spaces/${sales.id}/packages/${scope}/${name}`),
    );
    await toggle.click();
    await activation.getByTestId("audience-submit").click();
    expect((await off).status()).toBe(204);
    await expect(activation).toHaveCount(0);

    // Its home moved to Sales from the same sheet.
    await sheetAction(page, /Gérer l'accès…|Manage access…/);
    const move = accessDialog();
    await move.locator("#audience-owner-select").click();
    await page.getByRole("option", { name: new RegExp(`Sales${stamp}`) }).click();
    const moved = page.waitForResponse(
      (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith("/home"),
    );
    await move.getByTestId("audience-submit").click();
    const res = await moved;
    expect(res.status(), await res.text()).toBe(200);
    // The save ends after the move: the context closes once it has.
    await expect(move).toHaveCount(0);
    const detail = await apiClient.get(`/packages/agents/${scope}/${name}`);
    expect((await detail.json()).home_space_id).toBe(sales.id);
  } finally {
    await context.close();
  }
});
