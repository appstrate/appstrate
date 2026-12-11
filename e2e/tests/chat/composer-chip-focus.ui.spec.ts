// SPDX-License-Identifier: Apache-2.0

/**
 * A composer chip's X removes the control that held the focus: the focus moves to the control now
 * at the chip's place in its row (the next chip), else the one before it (the settings button at
 * worst), also when the chip leaves only once its request lands (a lifted limit).
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";

test("a chip's X hands the focus to the next chip, then back to the settings button", async ({
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, { title: "Focus" });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };

  // The chat over « Tous les espaces », its address's scope.
  const context = await createAuthedContext(browser, browserCtx.auth);
  // The inline-run model switch lives beside the model picker, which needs a model: its stored
  // preference stands in for the click.
  await context.addInitScript(
    (key) => localStorage.setItem(key, "on"),
    `appstrate:chat:inlineRunModel:${browserCtx.auth.userId}`,
  );
  const page = await context.newPage();
  try {
    await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
    await expect(page.locator("[data-trail]")).toContainText("Focus");
    // Two settings off their default: two chips, the inline-run model first.
    const settings = page.getByTestId("composer-settings-trigger");
    await settings.click();
    const panel = page.getByTestId("composer-panel");
    await panel.getByTestId("composer-context-all-spaces-item").click();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    const inlineChip = page.getByTestId("composer-inline-run-model-chip");
    const contextChip = page.getByTestId("composer-context-all-spaces-off-chip");
    await expect(inlineChip).toBeVisible();
    await expect(contextChip).toBeVisible();

    // From the keyboard: the first chip's X leaves the focus on the chip that took its place.
    await page.getByRole("button", { name: "Revenir au modèle par défaut pour les runs" }).focus();
    await page.keyboard.press("Enter");
    await expect(inlineChip).toHaveCount(0);
    await expect(contextChip).toBeFocused();
    // The last chip's X: nothing after it, the settings button before it takes the focus.
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: "Détailler de nouveau tous les espaces" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(contextChip).toHaveCount(0);
    await expect(settings).toBeFocused();
  } finally {
    await context.close();
  }
});

test("lifting a limit from its chip keeps the focus once the request lands", async ({
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const spaceId = browserCtx.org.defaultSpaceId;
  await createSpace(orgOnlyClient, `Gamma ${Date.now()}`);
  const created = await orgOnlyClient.post(`/orgs/${orgId}/chat/sessions`, {
    title: "Limitée",
    spaceId,
    restricted: true,
  });
  expect(created.status()).toBe(201);
  const { id } = (await created.json()) as { id: string };

  // The chat over « Tous les espaces », its address's scope.
  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, id));
    const chip = page.getByTestId("composer-limit-chip");
    await expect(chip).toBeVisible();
    await page.getByRole("button", { name: /^Lever la limite/ }).focus();
    const patched = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" && response.url().endsWith(`/sessions/${id}`),
    );
    await page.keyboard.press("Enter");
    expect((await patched).status()).toBe(204);
    await expect(chip).toHaveCount(0);
    await expect(page.getByTestId("composer-settings-trigger")).toBeFocused();
  } finally {
    await context.close();
  }
});
