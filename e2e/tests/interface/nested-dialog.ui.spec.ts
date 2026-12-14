// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";
import { apiIntegrationManifest } from "../../../apps/api/test/helpers/integration-manifests.ts";

/**
 * The opacity of black painted over a point by the dialog backdrops, from the topmost element
 * there down. Each backdrop covers the viewport; the ones under the topmost element add theirs.
 */
function dimAt(page: Page, x: number, y: number): Promise<number> {
  return page.evaluate(
    ({ px, py }) => {
      const alpha = (el: Element) => {
        const match = getComputedStyle(el).backgroundColor.match(/\/ ([\d.]+)\)$/);
        return (match ? Number(match[1]) : 0) * Number(getComputedStyle(el).opacity);
      };
      const stack = document.elementsFromPoint(px, py);
      const above = stack.slice(
        0,
        stack.findIndex((el) => el.getAttribute("role") === "dialog"),
      );
      const layers = (above.length ? above : stack).filter(
        (el) => el.getAttribute("data-slot") === "dialog-overlay",
      );
      return 1 - layers.reduce((clear, el) => clear * (1 - alpha(el)), 1);
    },
    { px: x, py: y },
  );
}

test("a nested dialog dims the one underneath, border included, and the margin closes it first", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const stamp = Date.now().toString(36);
  const integration = `${scope}/nested-${stamp}`;
  const agent = `${scope}/nested-host-${stamp}`;
  const created = await apiClient.post("/packages/integrations", {
    publish: true,
    manifest: apiIntegrationManifest({
      name: integration,
      displayName: `Nested ${stamp}`,
      auths: { api: { type: "api_key", credentialFields: ["api_key"] } },
      apiCall: { authKey: "api" },
    }),
  });
  expect(created.status(), await created.text()).toBe(201);
  const host = await apiClient.post("/packages/agents", {
    manifest: {
      name: agent,
      display_name: `Nested host ${stamp}`,
      schema_version: "0.2",
      type: "agent",
      version: "1.0.0",
      dependencies: { integrations: { [integration]: "1.0.0" } },
      integrations_configuration: { [integration]: { tools: ["api_call"] } },
    },
    content: "Use the integration.",
  });
  expect(host.status(), await host.text()).toBe(201);

  // « Lancer avec options… » over the agent page, then the connection picker of its integration
  // over that: two modals, one inside the other.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(at.studio(packageRest("agent", agent)));
  await page.getByRole("button", { name: "Actions", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Lancer avec options…" }).click();
  // Not by role: the nested modal hides everything else from assistive technology.
  const outer = page.locator('[role="dialog"]', {
    hasText: `Lancer Nested host ${stamp} avec options`,
  });
  await expect(outer).toBeVisible();
  await outer.getByTestId(`member-pick-edit-${integration}`).click();
  const nested = page.getByRole("dialog", { name: /^Connexions / });
  await expect(nested).toBeVisible();

  // A backdrop layer over the outer box, its border and its stacked content alike, and a margin
  // as dark as with one dialog. The boxes are measured on every poll: the outer dialog may still be
  // settling (its content loading) when the nested one opens. Both share their width and centre,
  // so the outer border shows only above the nested box: it is read there.
  const atOuterBorder = async () => {
    const box = await outer.boundingBox();
    const above = await nested.boundingBox();
    if (!box || !above) throw new Error("No dialog box");
    return dimAt(page, box.x + 0.5, (box.y + above.y) / 2);
  };
  await expect.poll(atOuterBorder).toBeCloseTo(0.5, 1);
  await expect.poll(() => dimAt(page, 10, 450)).toBeCloseTo(0.8, 1);

  // Outside both boxes, which are centred and narrower than the viewport. The click lands on the
  // nested dialog's own backdrop: the outer one is refused while a dialog is open above it.
  await page.mouse.click(10, 450);
  await expect(nested).toHaveCount(0);
  await expect(outer).toBeVisible();
  await expect.poll(() => dimAt(page, 10, 450)).toBeCloseTo(0.8, 1);

  await page.mouse.click(10, 450);
  await expect(outer).toHaveCount(0);
  await expect(page).toHaveURL(atPath(at.studio(packageRest("agent", agent))));
});
