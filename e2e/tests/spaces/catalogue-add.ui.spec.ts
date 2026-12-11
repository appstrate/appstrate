// SPDX-License-Identifier: Apache-2.0

/**
 * A Découvrir card's « Ajouter » is a split button: it adds to the space the catalogue acts in —
 * the last single space the reader worked in, since the catalogue's address names no space — and
 * its picker sends the package to another space. Each click posts to THE space the button names,
 * then the card says « Ajouté ».
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { menuItem } from "../../helpers/menu.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";

/** A Découvrir card, by its title: the innermost block holding the title and the add slot. */
function catalogueCard(page: Page, displayName: string): Locator {
  return page
    .locator("div")
    .filter({ has: page.getByRole("link", { name: displayName, exact: true }) })
    .filter({ hasText: /Ajout|Gérer l'accès…/ })
    .last();
}

test("« Ajouter » adds where its picker names, else to the last space worked in", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `cat-${Date.now().toString(36)}`;
  const displayName = `Test Agent ${name}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  // Authored, and so running, in Alpha only.
  await createAgent(apiClient.withSpace(alpha.id), scope, name);
  const addedTo = (page: Page) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        /\/api\/spaces\/[^/]+\/packages$/.test(response.url()),
    );

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    // ── Beta is the last space worked in: the card adds there unless its picker names another ──
    await page.goto(at.studio("dashboard", beta.id));
    await expect(page.getByTestId("org-switcher-button")).toHaveAttribute(
      "aria-label",
      new RegExp(beta.name),
    );
    await page.goto(at.catalogue("agent"));
    const card = catalogueCard(page, displayName);
    await expect(
      card.getByRole("button", { name: `Ajouter à ${beta.name}`, exact: true }),
    ).toBeVisible();

    // The picker names Default: the one click posts to Default, then « Ajouté ».
    await card.getByTestId("page-space-picker").click();
    await menuItem(page, "Default", { exact: true }).click();
    const toDefault = card.getByRole("button", { name: "Ajouter à Default", exact: true });
    await expect(toDefault).toBeVisible();
    const postedDefault = addedTo(page);
    await toDefault.click();
    const defaultResponse = await postedDefault;
    expect(new URL(defaultResponse.url()).pathname).toBe(
      `/api/spaces/${browserCtx.org.defaultSpaceId}/packages`,
    );
    expect(defaultResponse.request().postDataJSON()).toEqual({ packageId: `${scope}/${name}` });
    expect(defaultResponse.status()).toBe(201);
    await expect(card.getByText("Ajouté", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: /^Ajouter/ })).toHaveCount(0);

    // ── A new visit forgets the pick: the card acts in Beta again, one click, posted to Beta ──
    await page.goto(at.catalogue("agent"));
    const again = catalogueCard(page, displayName);
    const add = again.getByRole("button", { name: `Ajouter à ${beta.name}`, exact: true });
    await expect(add).toBeVisible();
    await expect(again.getByRole("button", { name: /^Ajouter/ })).toHaveCount(1);
    const posted = addedTo(page);
    await add.click();
    const response = await posted;
    expect(new URL(response.url()).pathname).toBe(`/api/spaces/${beta.id}/packages`);
    expect(response.request().postDataJSON()).toEqual({ packageId: `${scope}/${name}` });
    expect(response.status()).toBe(201);
    await expect(again.getByText("Ajouté", { exact: true })).toBeVisible();
  } finally {
    await context.close();
  }

  // Placed and on in Default now.
  const placed = await apiClient.get(`/spaces/${browserCtx.org.defaultSpaceId}/packages`);
  expect(placed.status()).toBe(200);
  const row = ((await placed.json()).data as { packageId: string; enabled?: boolean }[]).find(
    (candidate) => candidate.packageId === `${scope}/${name}`,
  );
  expect(row).toBeDefined();
  expect(row?.enabled).not.toBe(false);
});

test("Ajouter previews the published dependencies and reports what the chosen space still needs", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const service = `${scope}/calendar`;
  const agent = `${scope}/report`;
  const integration = await apiClient.post("/packages/integrations", {
    publish: true,
    manifest: {
      schema_version: "0.1",
      type: "integration",
      name: service,
      version: "1.0.0",
      display_name: "Calendar",
      source: {
        kind: "remote",
        remote: { url: "https://calendar.example.com/mcp", transport: "streamable-http" },
      },
      tools_policy: { search: {} },
    },
  });
  expect(integration.status(), await integration.text()).toBe(201);
  const definition = {
    schema_version: "0.1",
    type: "agent",
    name: agent,
    version: "1.0.0",
    display_name: "Calendar report",
  };
  const created = await apiClient.post("/packages/agents", {
    manifest: {
      ...definition,
      dependencies: { integrations: { [service]: "1.0.0" } },
      integrations_configuration: { [service]: { required: true, tools: ["search"] } },
    },
    content: "Report on my calendar.",
  });
  expect(created.status(), await created.text()).toBe(201);
  const path = `/packages/agents/${agent}`;
  const detail = await apiClient.get(path);
  const saved = await apiClient.patch(
    path,
    {
      manifest: {
        ...definition,
        dependencies: { integrations: {} },
        integrations_configuration: {},
      },
    },
    { "If-Match": detail.headers()["etag"]! },
  );
  expect(saved.status(), await saved.text()).toBe(200);
  const target = await createSpace(orgOnlyClient, "Reports");
  const at = addressesOf(browserCtx.org);
  const context = await createAuthedContext(browser, browserCtx.auth);
  try {
    const page = await context.newPage();
    // Reports is the last space worked in: the catalogue's « Ajouter » acts there.
    await page.goto(at.studio("dashboard", target.id));
    await expect(page.getByTestId("org-switcher-button")).toHaveAttribute("aria-label", /Reports/);
    await page.goto(at.catalogue("agent"));
    await catalogueCard(page, "Calendar report")
      .getByRole("button", { name: "Ajouter à Reports", exact: true })
      .click();
    const dialog = page.getByRole("dialog", { name: /Calendar report/ });
    await expect(dialog.getByText("Calendar", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: /agent seul/i }).click();
    await expect(
      page.getByText(`Activez ${service} pour pouvoir lancer ${agent} dans cet espace.`, {
        exact: true,
      }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});
