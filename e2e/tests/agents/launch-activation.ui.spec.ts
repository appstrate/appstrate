// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, packageRest } from "../../helpers/addresses.ts";
import { seedModel } from "../../helpers/models.ts";

test("a launch the page knows is blocked asks first, and picks up an external activation", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const integration = `${scope}/calendar`;
  const agent = `${scope}/report`;
  const placements = `/spaces/${browserCtx.org.defaultSpaceId}/packages`;
  await seedModel(apiClient);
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
  const report = await apiClient.post("/packages/agents", {
    manifest: {
      schema_version: "0.1",
      type: "agent",
      name: agent,
      version: "1.0.0",
      display_name: "Calendar report",
      dependencies: { integrations: { [integration]: "1.0.0" } },
      integrations_configuration: { [integration]: { required: true, tools: ["search"] } },
    },
    content: "Report on the calendar.",
  });
  expect(report.status(), await report.text()).toBe(201);
  expect((await apiClient.post(placements, { packageId: integration })).ok()).toBe(true);
  expect((await apiClient.delete(`${placements}/${integration}`)).ok()).toBe(true);

  await page.goto(addressesOf(browserCtx.org).studio(packageRest("agent", agent)));
  // The page's readiness already says the run is blocked (the warning dot): a click opens the
  // recovery from that verdict and sends no launch the server would refuse (#1934).
  const launches: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith("/run")) {
      launches.push(request.url());
    }
  });
  await expect(page.getByTestId("run-connection-warning")).toBeVisible();
  await page.getByRole("button", { name: "Lancer", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId(`integration-activate-${integration}`)).toBeEnabled();
  expect(launches).toEqual([]);

  // Another session fixes the placement while the launcher keeps the refusal open.
  // Deliver the visibility event explicitly: headless Chromium keeps background pages visible.
  const enabled = await apiClient.post(placements, { packageId: integration });
  expect(enabled.status(), await enabled.text()).toBe(201);
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await expect(dialog.getByText("Intégration prête", { exact: true })).toBeVisible();
  await expect(dialog.getByTestId("missing-connections-retry")).toBeEnabled();
  await expect(dialog.getByTestId("missing-connections-retry")).toHaveText("Lancer le run");
  await expect(dialog.getByRole("button", { name: /connecter/i })).toHaveCount(0);
  expect(launches).toEqual([]);
});
