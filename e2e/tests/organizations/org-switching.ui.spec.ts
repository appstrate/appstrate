// SPDX-License-Identifier: Apache-2.0

/**
 * Browser E2E tests for organization switching.
 * @tags @critical
 */

import { test, expect } from "../../fixtures/multi-org-browser.fixture.ts";
import { createAgent, createWebhook } from "../../helpers/seed.ts";
import { AgentsPage } from "../../pages/agents-page.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import { WebhooksPage } from "../../pages/webhooks-page.ts";
import {
  ALL_SPACES,
  addressesOf,
  atPath,
  inStudioOf,
  packageRest,
  underPath,
} from "../../helpers/addresses.ts";

test.describe("Org switching in UI", () => {
  test("Org switcher dropdown shows both orgs @smoke", async ({ authedPage: page, orgA, orgB }) => {
    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await expect(page.getByRole("heading", { name: /agents/i })).toBeVisible({
      timeout: 10_000,
    });

    const sidebar = new Sidebar(page);
    await sidebar.openSwitcher();

    await expect(sidebar.dropdownMenu.getByText(orgA.orgName)).toBeVisible();
    await expect(sidebar.dropdownMenu.getByText(orgB.orgName)).toBeVisible();
  });

  test("Agent list shows only current org agents", async ({
    authedPage: page,
    clientA,
    clientB,
    orgA,
    orgB,
  }) => {
    const scopeA = `@${orgA.orgSlug}`;
    const scopeB = `@${orgB.orgSlug}`;
    const agentA = `org-sw-a-${Date.now()}`;
    const agentB = `org-sw-b-${Date.now()}`;
    await createAgent(clientA, scopeA, agentA);
    await createAgent(clientB, scopeB, agentB);

    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await agents.expectAgentVisible(agentA);
    await agents.expectAgentNotVisible(agentB);
  });

  test("Switching org returns home and shows the other org agents @critical", async ({
    authedPage: page,
    clientA,
    clientB,
    orgA,
    orgB,
  }) => {
    const scopeA = `@${orgA.orgSlug}`;
    const scopeB = `@${orgB.orgSlug}`;
    const agentA = `sw-agent-a-${Date.now()}`;
    const agentB = `sw-agent-b-${Date.now()}`;
    await createAgent(clientA, scopeA, agentA);
    await createAgent(clientB, scopeB, agentB);

    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await agents.expectAgentVisible(agentA);

    const sidebar = new Sidebar(page);
    await sidebar.switchOrg(orgB);

    // The sidebar entry: the trail may name the same page while it lands.
    await page
      .getByRole("link", { name: "Agents", exact: true })
      .and(page.locator("[data-sidebar=menu-button]"))
      .click();
    await expect(page).toHaveURL(atPath(addressesOf(orgB).studio("agents")));
    await agents.waitForLoaded();
    await agents.expectAgentVisible(agentB);
    await agents.expectAgentNotVisible(agentA);
  });

  test("Clicking an org opens its address and keeps the switcher open", async ({
    authedPage: page,
    orgA,
    orgB,
  }) => {
    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await agents.waitForLoaded();

    const sidebar = new Sidebar(page);
    await sidebar.clickOrg(orgB.orgName);

    // The address is already the other organization's home: its chat, in the scope last worked in
    // there, « Tous les espaces » for an organization never opened…
    const b = addressesOf(orgB);
    await expect(page).toHaveURL(atPath(b.chat(ALL_SPACES)));
    // …while the switcher stays open on its workspaces.
    await expect(sidebar.dropdownMenu).toBeVisible();
    await expect(
      sidebar.dropdownMenu.getByRole("button", { name: "Tous les espaces", exact: true }),
    ).toBeVisible();

    // Closing it keeps that organization.
    await page.keyboard.press("Escape");
    await expect(sidebar.dropdownMenu).toHaveCount(0);
    await expect(page).toHaveURL(atPath(b.chat(ALL_SPACES)));
    await expect(sidebar.switcherButton).toHaveAttribute(
      "aria-label",
      new RegExp(`actuel : ${orgB.orgName}`),
    );

    // A workspace closes the switcher and rewrites the chat's address in that space; the Studio and
    // back the Chat keep that scope.
    await sidebar.switchSpace("Default");
    await expect(page).toHaveURL(atPath(b.chat(orgB.defaultSpaceId)));
    await expect(sidebar.switcherButton).toHaveAttribute(
      "aria-label",
      new RegExp(`actuel : ${orgB.orgName}, Default`),
    );
    await sidebar.openStudio();
    await expect(page).toHaveURL(inStudioOf(orgB.orgSlug, orgB.defaultSpaceId));
    await sidebar.openChat();
    await expect(page).toHaveURL(atPath(b.chat(orgB.defaultSpaceId)));
    await sidebar.openStudio();
    await expect(page).toHaveURL(inStudioOf(orgB.orgSlug, orgB.defaultSpaceId));

    // « Tous les espaces » rewrites the space segment to `all`.
    await sidebar.openSwitcher();
    await sidebar.dropdownMenu
      .getByRole("button", { name: "Tous les espaces", exact: true })
      .click();
    await expect(page).toHaveURL(inStudioOf(orgB.orgSlug, ALL_SPACES));
    await expect(sidebar.switcherButton).toHaveAttribute(
      "aria-label",
      new RegExp(`actuel : ${orgB.orgName}, Tous les espaces`),
    );
  });

  test("Enter on a focused org row switches there, as a click does", async ({
    authedPage: page,
    orgA,
    orgB,
  }) => {
    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await agents.waitForLoaded();

    const sidebar = new Sidebar(page);
    await sidebar.openSwitcher();
    // The rows sit inside the search field's cmdk root, which cancels Enter for its own items.
    await sidebar.dropdownMenu
      .getByTestId(/^org-item-/)
      .filter({ has: page.getByText(orgB.orgName, { exact: true }) })
      .focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(underPath(addressesOf(orgB).home()));
    await expect
      .poll(() => sidebar.switcherButton.getAttribute("aria-label"))
      .toContain(`actuel : ${orgB.orgName}`);
  });

  test("The gear of another org opens its settings page, whose « Retour » stays in that org", async ({
    authedPage: page,
    clientA,
    orgA,
    orgB,
  }) => {
    const scopeA = `@${orgA.orgSlug}`;
    const agentA = `gear-agent-a-${Date.now()}`;
    await createAgent(clientA, scopeA, agentA);
    await page.goto(addressesOf(orgA).studio(packageRest("agent", `${scopeA}/${agentA}`)));
    await expect(page.getByText(agentA).first()).toBeVisible({ timeout: 10_000 });

    const sidebar = new Sidebar(page);
    // Lands on organization B's settings address (asserted by the page object)…
    await sidebar.openOrgSettings(orgB);
    // …a full page naming that organization, with nothing of organization A's agent.
    await expect(page.getByText(orgB.orgName).first()).toBeVisible();
    await expect(page.getByText(agentA)).toHaveCount(0);

    // « Retour » leads to organization B's work (no Work address was left there: its home),
    // not to the page left in organization A.
    await page.getByRole("link", { name: "Retour", exact: true }).click();
    await expect(page).toHaveURL(underPath(addressesOf(orgB).home()));
    await expect(page.getByText(agentA)).toHaveCount(0);
  });

  test("Webhook page reflects current org context", async ({ authedPage: page, clientA, orgA }) => {
    const webhookUrl = `https://org-sw-wh-${Date.now()}.example.com/hook`;
    await createWebhook(clientA, { url: webhookUrl });

    const webhooks = new WebhooksPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await webhooks.goto();
    await webhooks.expectWebhookVisible(webhookUrl);
  });

  test("No stale data after org switch", async ({ authedPage: page, clientA, orgA, orgB }) => {
    const scopeA = `@${orgA.orgSlug}`;
    const uniqueAgent = `stale-check-${Date.now()}`;
    await createAgent(clientA, scopeA, uniqueAgent);

    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await agents.expectAgentVisible(uniqueAgent);

    const sidebar = new Sidebar(page);
    await sidebar.switchOrg(orgB);

    await page.getByRole("link", { name: "Agents", exact: true }).click();
    await agents.waitForLoaded();
    await agents.expectAgentNotVisible(uniqueAgent);
  });

  test("Back after switching organization shows the first organization's agents, never the second's", async ({
    authedPage: page,
    clientA,
    clientB,
    orgA,
    orgB,
  }) => {
    const agentA = `back-a-${Date.now()}`;
    const agentB = `back-b-${Date.now()}`;
    await createAgent(clientA, `@${orgA.orgSlug}`, agentA);
    await createAgent(clientB, `@${orgB.orgSlug}`, agentB);

    const agents = new AgentsPage(page, orgA.orgSlug, orgA.defaultSpaceId);
    await agents.goto();
    await agents.expectAgentVisible(agentA);

    const sidebar = new Sidebar(page);
    await sidebar.clickOrg(orgB.orgName);
    await expect(page).toHaveURL(underPath(addressesOf(orgB).home()));
    await page.keyboard.press("Escape");
    await sidebar.openStudio();
    await page
      .getByRole("link", { name: "Agents", exact: true })
      .and(page.locator("[data-sidebar=menu-button]"))
      .click();
    await expect(page).toHaveURL(underPath(addressesOf(orgB).home()));
    await agents.expectAgentVisible(agentB);

    // Back through B's own entries until the address is A's again.
    for (let step = 0; step < 5 && !page.url().includes(`/o/${orgA.orgSlug}/`); step++) {
      await page.goBack();
    }
    await expect(page).toHaveURL(atPath(addressesOf(orgA).studio("agents")));
    await agents.waitForLoaded();
    await agents.expectAgentVisible(agentA);
    await agents.expectAgentNotVisible(agentB);
    await expect
      .poll(() => sidebar.switcherButton.getAttribute("aria-label"))
      .toContain(`actuel : ${orgA.orgName}`);
  });
});
