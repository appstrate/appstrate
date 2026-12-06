// SPDX-License-Identifier: Apache-2.0

/**
 * A Découvrir card's « Ajouter » adds where the reader works. With a space selected, it posts to
 * that space in one click and turns into « Ajouté ». In « Tous les espaces » no space is the
 * context: the same card opens « Qui peut utiliser », those where the package already runs ticked,
 * and ticking one and saving posts to THAT space, never the hidden working one; unticking
 * switches it off there, keeping the placement, and « Retirer » takes it out.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { createOverviewContext } from "../../helpers/overview.ts";

/** A Découvrir card, by its title: the innermost block holding the title and the add slot. */
function catalogueCard(page: Page, displayName: string): Locator {
  return page
    .locator("div")
    .filter({ has: page.getByRole("button", { name: displayName, exact: true }) })
    .filter({ hasText: /Ajout/ })
    .last();
}

test("« Ajouter » adds to the working space, and in « Tous les espaces » to the space ticked", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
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

  // ── In Beta: one click, posted to Beta, then « Ajouté » ──
  const inBeta = await (
    await createAuthedContext(browser, browserCtx.auth, orgId, beta.id)
  ).newPage();
  try {
    await inBeta.goto("/catalogue/agent");
    const card = catalogueCard(inBeta, displayName);
    const add = card.getByRole("button", { name: "Ajouter", exact: true });
    await expect(add).toBeVisible();
    await expect(card.getByRole("button", { name: /^Ajouter/ })).toHaveCount(1);
    const posted = addedTo(inBeta);
    await add.click();
    const response = await posted;
    expect(new URL(response.url()).pathname).toBe(`/api/spaces/${beta.id}/packages`);
    expect(response.request().postDataJSON()).toEqual({ packageId: `${scope}/${name}` });
    expect(response.status()).toBe(201);
    await expect(card.getByText("Ajouté", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: /^Ajouter/ })).toHaveCount(0);
  } finally {
    await inBeta.context().close();
  }

  // ── In « Tous les espaces » over Default: « Qui peut utiliser », the tick is where it lands ──
  const context = await createOverviewContext(
    browser,
    browserCtx.auth,
    orgId,
    browserCtx.org.defaultSpaceId,
  );
  const page = await context.newPage();
  try {
    await page.goto("/catalogue/agent");
    const card = catalogueCard(page, displayName);
    // It runs in Alpha and Beta: the trigger asks the space and counts those. Once nothing is left
    // to add (a personal space takes only what the organization offers), it says where it runs.
    const trigger = card.getByRole("button", { name: /^(Ajouter à…|Ajouté ·)/ });
    await expect(trigger).toHaveAccessibleName(/\b2 espaces$/);
    await trigger.click();
    const dialog = page.getByRole("dialog", { name: /Qui peut utiliser/ });
    await expect(dialog).toBeVisible();
    const box = (spaceId: string) => page.getByTestId(`audience-space-${spaceId}`);
    // Where it runs: ticked.
    for (const running of [alpha.id, beta.id]) await expect(box(running)).toBeChecked();
    // Where it may be added: offered, unticked.
    await expect(box(browserCtx.org.defaultSpaceId)).not.toBeChecked();

    await box(browserCtx.org.defaultSpaceId).click();
    const posted = addedTo(page);
    await page.getByTestId("audience-submit").click();
    const response = await posted;
    expect(new URL(response.url()).pathname).toBe(
      `/api/spaces/${browserCtx.org.defaultSpaceId}/packages`,
    );
    expect(response.status()).toBe(201);
    await expect(dialog).toHaveCount(0);
    // The count follows: it runs in three spaces now, and nowhere is left to add it.
    await expect(trigger).toHaveAccessibleName(/^Ajouté · 3 espaces$/);

    // Unticking switches it off in THAT space; the placement stays, with its settings.
    await trigger.click();
    await expect(dialog).toBeVisible();
    await box(beta.id).click();
    const sent: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "DELETE") sent.push(new URL(request.url()).pathname);
    });
    const switchedOff = page.waitForResponse(
      (candidate) =>
        candidate.request().method() === "DELETE" &&
        candidate.url().includes(`/api/spaces/${beta.id}/packages/`),
    );
    await page.getByTestId("audience-submit").click();
    const deactivation = await switchedOff;
    expect(decodeURIComponent(new URL(deactivation.url()).pathname)).toBe(
      `/api/spaces/${beta.id}/packages/${scope}/${name}`,
    );
    expect(deactivation.ok()).toBe(true);
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName(/\b2 espaces$/);
    expect(sent.filter((path) => path.includes("/shares/"))).toEqual([]);
  } finally {
    await context.close();
  }

  // Switched off in Beta, still placed there.
  const inBetaNow = await orgOnlyClient.get(`/spaces/${beta.id}/packages`);
  expect(inBetaNow.status()).toBe(200);
  const betaRow = (
    (await inBetaNow.json()).data as { packageId: string; enabled?: boolean }[]
  ).find((candidate) => candidate.packageId === `${scope}/${name}`);
  expect(betaRow?.enabled).toBe(false);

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
  const context = await createAuthedContext(
    browser,
    browserCtx.auth,
    browserCtx.org.orgId,
    target.id,
  );
  try {
    const page = await context.newPage();
    await page.goto("/catalogue/agent");
    await catalogueCard(page, "Calendar report")
      .getByRole("button", { name: "Ajouter", exact: true })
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
