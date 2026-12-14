// SPDX-License-Identifier: Apache-2.0

/**
 * Switching a package on from the catalogue, an organization page that names no space:
 *   - a Découvrir card carries one control, « Gérer l'accès… », whatever space the reader last
 *     worked in: it leads to the sheet's « Accès », which decides every space at once, and the card
 *     marks a package running somewhere the reader sees;
 *   - the « Par espace » table's bulk activation names its target: its picker starts empty and the
 *     button stays disabled, its reason written beside it, until a space is picked;
 *   - switching an agent on there asks about the integrations it needs that the space lacks.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { openCardAccess } from "../../helpers/catalogue.ts";
import { menuItem } from "../../helpers/menu.ts";
import { chooseReachMode } from "../../helpers/reach.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";

/** A Découvrir card, by its title: the innermost block holding the title and its access control. */
function catalogueCard(page: Page, displayName: string): Locator {
  return page
    .locator("div")
    .filter({ has: page.getByRole("link", { name: displayName, exact: true }) })
    .filter({ has: page.getByRole("button", { name: /^Gérer l'accès…/ }) })
    .last();
}

/** The POST that places a package in a space (`/api/spaces/<id>/packages`). */
const placedIn = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      /\/api\/spaces\/[^/]+\/packages$/.test(response.url()),
  );

async function runsIn(
  client: { get: (path: string) => Promise<{ status(): number; json(): Promise<unknown> }> },
  spaceId: string,
  packageId: string,
): Promise<boolean> {
  const listed = await client.get(`/spaces/${spaceId}/packages`);
  expect(listed.status()).toBe(200);
  const rows = ((await listed.json()) as { data: { packageId: string; enabled?: boolean }[] }).data;
  const row = rows.find((candidate) => candidate.packageId === packageId);
  return !!row && row.enabled !== false;
}

test("a card's « Gérer l'accès… » switches the package on where « Accès » says, whatever the last space", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `cat-${Date.now().toString(36)}`;
  const id = `${scope}/${name}`;
  const displayName = `Test Agent ${name}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  // Authored, and so running, in Alpha only.
  await createAgent(apiClient.withSpace(alpha.id), scope, name);

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    // Beta is the last space worked in: the card still names no space and adds nowhere by itself.
    await page.goto(at.studio("dashboard", beta.id));
    await expect(page.getByTestId("org-switcher-button")).toHaveAttribute(
      "aria-label",
      new RegExp(beta.name),
    );
    await page.goto(at.catalogue("agent"));
    const card = catalogueCard(page, displayName);
    const access = card.getByRole("button", { name: /^Gérer l'accès…/ });
    await expect(access).toHaveCount(1);
    // Running in Alpha, a space the reader sees: the control carries the check.
    await expect(access).toHaveAccessibleName(/Activé dans au moins un espace/);
    await expect(card.getByRole("button", { name: /^Ajouter/ })).toHaveCount(0);
    await expect(card.getByTestId("page-space-picker")).toHaveCount(0);

    // « Accès » adds Beta among the chosen spaces, switched on: one PUT of the whole access.
    const panel = await openCardAccess(page, card);
    await chooseReachMode(page, "audience-space", "chosen");
    await panel.getByTestId(`audience-space-${beta.id}`).click();
    await expect(panel.getByTestId(`audience-switch-${beta.id}`)).toBeChecked();
    const put = page.waitForResponse(
      (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith("/access"),
    );
    await page.getByTestId("audience-submit").click();
    const response = await put;
    expect(response.status(), await response.text()).toBe(200);
    await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  } finally {
    await context.close();
  }

  expect(await runsIn(apiClient, beta.id, id)).toBe(true);
  expect(await runsIn(apiClient, alpha.id, id)).toBe(true);
});

test("« Par espace » installs the selection only once its space is picked", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `bulk-${Date.now().toString(36)}`;
  const id = `${scope}/${name}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  await createAgent(apiClient.withSpace(alpha.id), scope, name);

  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    // Beta last worked in: the bulk picker does not take it for a choice.
    await page.goto(at.studio("dashboard", beta.id));
    await expect(page.getByTestId("org-switcher-button")).toHaveAttribute(
      "aria-label",
      new RegExp(beta.name),
    );
    await page.goto(at.catalogue("agent", "spaces"));
    await page
      .getByRole("checkbox", { name: `Sélectionner Test Agent ${name}`, exact: true })
      .check();
    const install = page.getByRole("button", { name: "Installer la sélection (1)", exact: true });
    await expect(install).toBeDisabled();
    await expect(install).toHaveAccessibleDescription("Choisissez l'espace où l'installer");
    await expect(
      page.getByText("Choisissez l'espace où l'installer", { exact: true }),
    ).toBeVisible();

    await page.getByTestId("page-space-picker").click();
    await menuItem(page, beta.name, { exact: true }).click();
    await expect(install).toBeEnabled();
    await expect(page.getByText("Choisissez l'espace où l'installer", { exact: true })).toHaveCount(
      0,
    );
    const posted = placedIn(page);
    await install.click();
    const response = await posted;
    expect(new URL(response.url()).pathname).toBe(`/api/spaces/${beta.id}/packages`);
    expect(response.request().postDataJSON()).toEqual({ packageId: id });
    expect(response.status()).toBe(201);
  } finally {
    await context.close();
  }

  expect(await runsIn(apiClient, beta.id, id)).toBe(true);
});

test("installing an agent asks about the integrations its published version needs, and reports what the space still lacks", async ({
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
  // The draft drops the dependency: the dialog reads the published version, not the draft.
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
  const target = await createSpace(orgOnlyClient, `Reports ${Date.now()}`);
  const at = addressesOf(browserCtx.org);
  const context = await createAuthedContext(browser, browserCtx.auth);
  try {
    const page = await context.newPage();
    await page.goto(at.catalogue("agent", "spaces"));
    await page.getByRole("checkbox", { name: "Sélectionner Calendar report", exact: true }).check();
    // Reports is the one space the selection can still be switched on in: picked by itself.
    await expect(
      page.getByRole("img", { name: `Espace : ${target.name}`, exact: true }),
    ).toBeVisible();
    const install = page.getByRole("button", { name: "Installer la sélection (1)", exact: true });
    await expect(install).toBeEnabled();
    await install.click();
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
