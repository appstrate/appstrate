// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's « Configuration » lists only the sections it has something to configure in:
 * « Connexions » for an agent declaring an integration, « Entrées par défaut » for one declaring an
 * input. A section the agent does not have is an unknown name in the address: the rail opens its
 * first section, « Modèle ».
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, configurationRest } from "../../helpers/addresses.ts";
import { createAgent, createAgentWithInputSchema } from "../../helpers/seed.ts";

const rail = (page: Page) => page.getByRole("navigation", { name: "Configuration", exact: true });
const entry = (page: Page, name: string) => rail(page).getByRole("link", { name });

test("an agent declaring neither integration nor input has no « Connexions » nor « Entrées par défaut »", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `bare-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);
  const at = addressesOf(browserCtx.org);

  for (const asked of ["inputs", "connections"]) {
    await page.goto(at.studio(configurationRest("agent", `${scope}/${name}`, asked)));
    await expect(entry(page, "Modèle")).toHaveAttribute("aria-current", "page");
    await expect(entry(page, "Entrées par défaut")).toHaveCount(0);
    await expect(entry(page, "Connexions")).toHaveCount(0);
  }
});

test("an agent declaring an input has « Entrées par défaut », still no « Connexions »", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `inputs-${Date.now().toString(36)}`;
  await createAgentWithInputSchema(apiClient, scope, name, {
    destination: { type: "string", title: "Destination" },
  });
  await page.goto(
    addressesOf(browserCtx.org).studio(configurationRest("agent", `${scope}/${name}`, "inputs")),
  );
  await expect(entry(page, "Entrées par défaut")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("textbox", { name: "Destination", exact: true })).toBeVisible();
  await expect(entry(page, "Connexions")).toHaveCount(0);
});

test("an agent declaring an integration has « Connexions », still no « Entrées par défaut »", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const stamp = Date.now().toString(36);
  const integration = `${scope}/calendar-${stamp}`;
  const agent = `${scope}/connected-${stamp}`;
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
  const declared = await apiClient.post("/packages/agents", {
    manifest: {
      schema_version: "0.1",
      type: "agent",
      name: agent,
      version: "1.0.0",
      display_name: "Calendar report",
      dependencies: { integrations: { [integration]: "1.0.0" } },
      integrations_configuration: { [integration]: { tools: ["search"] } },
    },
    content: "Report on the calendar.",
  });
  expect(declared.status(), await declared.text()).toBe(201);

  await page.goto(
    addressesOf(browserCtx.org).studio(configurationRest("agent", agent, "connections")),
  );
  await expect(entry(page, "Connexions")).toHaveAttribute("aria-current", "page");
  await expect(entry(page, "Entrées par défaut")).toHaveCount(0);
});
