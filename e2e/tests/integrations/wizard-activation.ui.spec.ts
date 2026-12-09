// SPDX-License-Identifier: Apache-2.0

/**
 * The MCP wizard's « Activer » asks « Accès » first; a save that switches the integration on here
 * and is refused in another space leaves the step, yet keeps the dialog and its refusal.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createSpace } from "../../helpers/seed.ts";

test("a partial refusal outlives the inactive step the activation leaves", async ({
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
  // No offer (a first publish writes one), switched off here and in another team space: no space
  // runs it, so « Accès » is asked first.
  const unset = await apiClient.put(`/packages/${integration}/access`, {
    all_personal_spaces: false,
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
    (url) => url.pathname === `/api/spaces/${other.id}/packages`,
    (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            status: 409,
            contentType: "application/problem+json",
            body: JSON.stringify({ type: "about:blank", status: 409, code: "e2e", detail }),
          })
        : route.continue(),
  );

  await page.goto(`/integrations/new/mcp?package=${encodeURIComponent(integration)}`);
  await page.getByTestId("integration-wizard-activate").click();
  // Its home alone: the spaces are listed under « Espaces choisis ».
  await page.getByTestId("audience-space-chosen").click();
  await page.getByTestId(`audience-space-${other.id}`).click();
  await page.getByTestId("audience-submit").click();

  // Switched on here: the wizard moves past the inactive step…
  await expect(page.getByTestId("integration-wizard-activate")).toHaveCount(0);
  // …and « Accès » still shows what the other space refused.
  await expect(page.getByRole("dialog").getByText(detail)).toBeVisible();
  await expect(page.getByTestId("audience-submit")).toBeVisible();
});
