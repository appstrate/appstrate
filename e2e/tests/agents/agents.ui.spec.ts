// SPDX-License-Identifier: Apache-2.0

/**
 * Browser E2E tests for agent visibility across spaces.
 * @tags @critical
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace, activatePackageInSpace } from "../../helpers/seed.ts";
import { addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";
import { AgentsPage } from "../../pages/agents-page.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import { WebhooksPage } from "../../pages/webhooks-page.ts";

test.describe("Agent visibility in UI", () => {
  test("a bookmarked agent run filter survives a reload and sends the same status", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const { id } = await createAgent(apiClient, `@${browserCtx.org.orgSlug}`, "bookmark-runs");
    const filteredRead = () =>
      page.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          response.request().method() === "GET" &&
          url.pathname.endsWith("/runs") &&
          url.searchParams.get("status") === "failed"
        );
      });
    const first = filteredRead();
    await page.goto(
      `${addressesOf(browserCtx.org).studio(packageRest("agent", id))}?agentRunStatus=failed#runs`,
    );
    expect((await first).ok()).toBe(true);
    await expect(page).toHaveURL(/agentRunStatus=failed#runs$/);
    const again = filteredRead();
    await page.reload();
    expect((await again).ok()).toBe(true);
    await expect(page).toHaveURL(/agentRunStatus=failed#runs$/);
  });

  test("Default space shows the agents authored in it on /agents", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const agentName = `ui-agent-all-${Date.now()}`;
    await createAgent(apiClient, scope, agentName);

    const agents = new AgentsPage(page, browserCtx.org.orgSlug, browserCtx.org.defaultSpaceId);
    await agents.goto();
    await agents.expectAgentVisible(agentName);
  });

  test("Custom space shows only the agents placed there", async ({
    browser,
    apiClient,
    browserCtx,
    orgOnlyClient,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const placedAgent = `ui-placed-${Date.now()}`;
    const hiddenAgent = `ui-hidden-${Date.now()}`;
    await createAgent(apiClient, scope, placedAgent);
    await createAgent(apiClient, scope, hiddenAgent);

    const customSpace = await createSpace(orgOnlyClient, `UI Custom ${Date.now()}`);
    await activatePackageInSpace(orgOnlyClient, customSpace.id, `${scope}/${placedAgent}`);

    const context = await createAuthedContext(browser, browserCtx.auth);
    const customPage = await context.newPage();
    const agents = new AgentsPage(customPage, browserCtx.org.orgSlug, customSpace.id);
    await agents.goto();
    await agents.expectAgentVisible(placedAgent);
    await agents.expectAgentNotVisible(hiddenAgent);
    await context.close();
  });

  test("Switching space via sidebar updates agent list @smoke", async ({
    authedPage: page,
    apiClient,
    browserCtx,
    orgOnlyClient,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const agentName = `ui-switch-${Date.now()}`;
    await createAgent(apiClient, scope, agentName);

    const customSpace = await createSpace(orgOnlyClient, `SwitchApp ${Date.now()}`);

    const agents = new AgentsPage(page, browserCtx.org.orgSlug, browserCtx.org.defaultSpaceId);
    await agents.goto();
    await agents.expectAgentVisible(agentName);

    const sidebar = new Sidebar(page);
    await sidebar.switchSpace(customSpace.name);
    // The space segment is rewritten; the page stays the agents list.
    await expect(page).toHaveURL(
      atPath(addressesOf(browserCtx.org).studio("agents", customSpace.id)),
    );

    await agents.expectAgentNotVisible(agentName);
  });

  test("Schedules page loads for current space context", async ({
    authedPage: page,
    browserCtx,
  }) => {
    await page.goto(addressesOf(browserCtx.org).studio("schedules"));
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible({
      timeout: 10_000,
    });
  });

  test("Webhooks page shows current space webhooks", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const webhookUrl = `https://ui-test-${Date.now()}.example.com/hook`;
    await apiClient.post("/webhooks", {
      level: "org",
      url: webhookUrl,
      events: ["run.success"],
    });

    const webhooks = new WebhooksPage(page, browserCtx.org.orgSlug, browserCtx.org.defaultSpaceId);
    await webhooks.goto();
    await webhooks.expectWebhookVisible(webhookUrl);
  });
});
