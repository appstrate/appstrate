// SPDX-License-Identifier: Apache-2.0

/**
 * Where a package goes is the catalogue's (#2611). Its page governs nothing: no access, activation
 * or owner entry in its Actions menu, the audience read-only. « Gérer dans le catalogue » opens the
 * package's sheet, whose Actions menu switches it off in a space and moves its home.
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
    for (const deed of [
      /Gérer l'accès…|Manage access…/,
      /Gérer l'activation…|Manage activation…/,
      /Changer de propriétaire…|Change owner…/,
    ]) {
      await expect(menu.getByRole("menuitem", { name: deed })).toHaveCount(0);
    }
    await page.keyboard.press("Escape");

    // The audience, read-only, and the way to the catalogue.
    const audience = page.getByTestId("package-audience-row");
    await expect(audience).toBeVisible();
    await expect(audience.getByRole("button")).toHaveCount(0);
    await page
      .getByRole("link", { name: /Gérer dans le catalogue|Manage in the catalogue/ })
      .click();
    await expect(page).toHaveURL(/\/catalogue\/agent\?.*package=/);

    // Switched off in Sales from the sheet.
    await sheetAction(page, /Gérer l'activation…|Manage activation…/);
    const activation = page.getByRole("dialog", { name: /Activation de|Activation of/ });
    const toggle = activation.getByTestId(`activation-switch-${sales.id}`);
    await expect(toggle).toBeChecked();
    const off = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        r.url().endsWith(`/spaces/${sales.id}/packages/${scope}/${name}`),
    );
    await toggle.click();
    expect((await off).status()).toBe(204);
    await expect(toggle).not.toBeChecked();
    await page.keyboard.press("Escape");
    await expect(activation).toHaveCount(0);

    // Its home moved to Sales from the same sheet.
    await sheetAction(page, /Changer de propriétaire…|Change owner…/);
    const move = page.getByRole("dialog", { name: /Changer de propriétaire|Change owner/ });
    await move.getByRole("combobox").click();
    await page.getByRole("option", { name: `Sales${stamp}` }).click();
    const moved = page.waitForResponse(
      (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith("/home"),
    );
    await move.getByRole("button", { name: /^(Transférer|Transfer)$/ }).click();
    const res = await moved;
    expect(res.status(), await res.text()).toBe(200);
    const detail = await apiClient.get(`/packages/agents/${scope}/${name}`);
    expect((await detail.json()).home_space_id).toBe(sales.id);
  } finally {
    await context.close();
  }
});
