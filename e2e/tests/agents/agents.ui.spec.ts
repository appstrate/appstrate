// SPDX-License-Identifier: Apache-2.0

/**
 * Browser E2E tests for agent visibility across spaces.
 * @tags @critical
 */

import type { Locator } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace, activatePackageInSpace } from "../../helpers/seed.ts";
import { addressesOf, atPath, packageRest, runRest } from "../../helpers/addresses.ts";
import { seedModel } from "../../helpers/models.ts";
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

  test("a long description is read whole in the agent's overview", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const id = `@${browserCtx.org.orgSlug}/long-description`;
    const description = `Reads the request, ${"then checks every line of it, ".repeat(8)}then answers. See https://example.invalid/${"procedure-".repeat(12)}end`;
    const created = await apiClient.post("/packages/agents", {
      manifest: {
        schema_version: "0.1",
        name: id,
        display_name: "Long description",
        version: "0.1.0",
        type: "agent",
        description,
      },
      content: "You are a test agent.",
    });
    expect(created.status()).toBe(201);

    await page.goto(addressesOf(browserCtx.org).studio(packageRest("agent", id)));
    const value = page.getByRole("definition").filter({ hasText: description });
    await expect(value).toBeVisible();
    // Neither cut at the end of its line nor wider than its card.
    expect(await value.evaluate((dd) => dd.scrollWidth <= dd.clientWidth)).toBe(true);
  });

  test("a conversation agent is launched as any other, its message written on several lines", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const { orgSlug, defaultSpaceId } = browserCtx.org;
    const at = addressesOf(browserCtx.org);
    await seedModel(apiClient);
    await createAgent(apiClient, `@${orgSlug}`, "worker");
    const id = `@${orgSlug}/assistant`;
    const created = await apiClient.post("/packages/agents", {
      manifest: {
        schema_version: "0.1",
        name: id,
        display_name: "Mail assistant",
        version: "0.1.0",
        type: "agent",
        description: "Talks",
        _meta: { "dev.appstrate/interaction": { message_field: "request" } },
        input: { schema: { type: "object", properties: { request: { type: "string" } } } },
      },
      content: "You are a test agent.",
    });
    expect(created.status()).toBe(201);
    // No model answers here: the launch is taken, and the page of its run opened.
    const run = "run_launched";
    const isLaunch = (url: URL) => url.pathname === `/api/agents/${id}/run`;
    await page.route(isLaunch, (route) =>
      route.fulfill({ status: 201, json: { id: run, warnings: [] } }),
    );

    const marked = page.getByRole("row", { name: /Mail assistant/ });
    const other = page.getByRole("row", { name: /Test Agent worker/ });
    const launcher = (row: Locator) => row.getByRole("button", { name: "Lancer", exact: true });
    const agents = at.studio("agents");
    await page.goto(agents);
    await expect(launcher(marked)).toBeVisible();
    await expect(launcher(other)).toBeVisible();
    await page.goto(`${agents}?interaction=conversation`);
    await expect(launcher(marked)).toBeVisible();
    await expect(other).toHaveCount(0);

    await launcher(marked).click();
    const dialog = page.getByRole("dialog");
    const message = dialog.getByRole("textbox", { name: "request" });
    await expect(message).toBeFocused();
    await page.keyboard.type("Sort my mail");
    await page.keyboard.press("Enter");
    await page.keyboard.type("then archive it");
    await expect(message).toHaveValue("Sort my mail\nthen archive it");
    const launched = page.waitForRequest((request) => isLaunch(new URL(request.url())));
    await page.keyboard.press("ControlOrMeta+Enter");
    expect((await launched).postDataJSON()).toEqual({
      input: { request: "Sort my mail\nthen archive it" },
    });
    await expect(page).toHaveURL(atPath(at.studio(runRest(id, run), defaultSpaceId)));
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
