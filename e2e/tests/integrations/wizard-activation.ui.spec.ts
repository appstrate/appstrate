// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP wizard's « Activer » leads to the sheet's « Accès » first; a save whose access write is
 * refused switches nothing on (the access goes first): « Accès » keeps its refusal and its draft,
 * and the wizard is still on its step.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { chooseReachMode } from "../../helpers/reach.ts";
import { createSpace } from "../../helpers/seed.ts";

test("a refused access keeps « Accès » and its refusal, and the inactive step", async ({
  authedPage: page,
  apiClient,
  orgOnlyClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const integration = `${scope}/calendar`;
  const created = await apiClient.post("/packages/integrations", {
    publish: true,
    manifest: {
      schema_version: "0.1",
      type: "integration",
      name: integration,
      version: "1.0.0",
      display_name: "Calendar",
      source: {
        kind: "remote",
        remote: { url: "https://calendar.example.com/mcp", transport: "streamable-http" },
      },
      tools_policy: { search: {} },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  // No offer, switched off here and in another team space: no space
  // runs it, so « Accès » is asked first.
  const unset = await apiClient.put(`/packages/${integration}/access`, {
    all_team_spaces: false,
    space_ids: [],
  });
  expect(unset.status(), await unset.text()).toBe(200);
  const other = await createSpace(orgOnlyClient, `Other${Date.now().toString(36)}`);
  for (const spaceId of [browserCtx.org.defaultSpaceId, other.id]) {
    const placements = `/spaces/${spaceId}/packages`;
    expect((await apiClient.post(placements, { packageId: integration })).ok()).toBe(true);
    expect((await apiClient.delete(`${placements}/${integration}`)).ok()).toBe(true);
  }

  const detail = "Refused in the other space";
  await page.route(
    (url) => url.pathname === `/api/packages/${integration}/access`,
    (route) =>
      route.request().method() === "PUT"
        ? route.fulfill({
            status: 409,
            contentType: "application/problem+json",
            body: JSON.stringify({ type: "about:blank", status: 409, code: "e2e", detail }),
          })
        : route.continue(),
  );

  await page.goto(
    addressesOf(browserCtx.org).studio(
      `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
    ),
  );
  await page.getByTestId("integration-wizard-activate").click();
  await expect(page).toHaveURL(/#access$/);
  // The other space holds it switched off: ticked, and unticking it takes the access away.
  await chooseReachMode(page, "audience-space", "chosen");
  const otherBox = page.getByTestId(`audience-space-${other.id}`);
  await expect(otherBox).toBeChecked();
  await otherBox.click();
  await page.getByTestId("audience-submit").click();
  const narrowing = page.getByRole("button", { name: "Réduire l'accès", exact: true });
  await narrowing.click();

  // « Accès » shows the refusal, and nothing was switched on here: the step stays.
  await expect(page.getByTestId("audience-error")).toContainText(detail);
  await expect(page.getByTestId("audience-submit")).toBeVisible();
  // By its full name: the confirmation fading out still holds its own « Annuler ».
  await page.getByRole("button", { name: "Annuler les modifications", exact: true }).click();
  await page.goBack();
  await expect(page.getByTestId("integration-wizard-activate")).toBeVisible();
});
