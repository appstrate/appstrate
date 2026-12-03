// SPDX-License-Identifier: Apache-2.0

/**
 * The agent's model at the organization level (#2542): in « Tous les espaces » the Modèle section
 * edits the organization's default (`PATCH /api/org-packages/{scope}/{name}/settings`). A space
 * with no model of its own takes it, its inherit option naming it; a space that picks its own
 * uses that one, and inherits again once it clears it. The level follows the global switcher only.
 *
 * Nothing reaches a model provider: the keys are rows, never used.
 */

import type { Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { listModels, seedModel } from "../../helpers/models.ts";
import { Sidebar } from "../../pages/sidebar.ts";

/** An id the catalog carries for Anthropic, beside the one `seedModel` adds. */
const SECOND_MODEL = "claude-opus-4-7";

const pathOf = (url: string) => decodeURIComponent(new URL(url).pathname);

/** The model pick of the agent's Modèle section (the first select of its « Modèle utilisé » row). */
function modelPicker(page: Page) {
  return page
    .locator('[data-slot="setting-row"]')
    .filter({ hasText: "Modèle utilisé" })
    .getByRole("combobox")
    .first();
}

/** Picks the option reading exactly `option` in the model select, saves, and returns the PATCH sent to `path`. */
async function pickAndSave(page: Page, option: string, path: string) {
  await modelPicker(page).click();
  await page
    .getByRole("option")
    .filter({ has: page.getByText(option, { exact: true }) })
    .click();
  const saved = page.waitForResponse(
    (response) => response.request().method() === "PATCH" && pathOf(response.url()) === path,
  );
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  const response = await saved;
  expect(response.status(), await response.text()).toBe(200);
  return response;
}

test("a space inherits the organization's model until it picks its own, and again once it clears it", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const { orgId, orgSlug } = browserCtx.org;
  const scope = `@${orgSlug}`;
  const name = `org-model-${Date.now().toString(36)}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  await createAgent(apiClient.withSpace(alpha.id), scope, name);

  const { configId } = await seedModel(apiClient);
  const second = await apiClient.post("/models", { modelId: SECOND_MODEL, config_id: configId });
  expect(second.status(), await second.text()).toBe(201);
  const models = (await listModels(apiClient)).filter((m) => m.source !== "built-in");
  const orgDefault = models.find((m) => m.is_default === true);
  const picked = models.find((m) => m.is_default !== true);
  expect(orgDefault, "the org's default model").toBeDefined();
  expect(picked, "a second model to pick").toBeDefined();
  const pickedLabel = String(picked!.label);
  const ownLabel = String(orgDefault!.label);
  const inheritOrganization = `Hériter de l’organisation (${pickedLabel})`;

  const context = await createAuthedContext(browser, browserCtx.auth, orgId, alpha.id);
  const page = await context.newPage();
  const sidebar = new Sidebar(page);
  try {
    await page.goto(`/agents/${scope}/${name}?agentSettings=model#settings`);
    await expect(modelPicker(page)).toBeVisible();

    // « Tous les espaces »: the section edits the organization's model.
    await sidebar.switchToAllSpaces();
    const orgWrite = await pickAndSave(
      page,
      pickedLabel,
      `/api/org-packages/${scope}/${name}/settings`,
    );
    expect(orgWrite.request().postDataJSON()).toEqual({
      modelId: picked!.id,
      generation_config: null,
    });
    await expect(modelPicker(page)).toContainText(pickedLabel);

    // Alpha picks none: its inherit option names the organization's model.
    await sidebar.switchSpace(alpha.name);
    await expect(modelPicker(page)).toContainText(inheritOrganization);

    // Alpha picks its own: that one is shown, and stored in Alpha.
    const modelPath = `/api/agents/${scope}/${name}/model`;
    await pickAndSave(page, ownLabel, modelPath);
    await expect(modelPicker(page)).toContainText(ownLabel);
    await expect(modelPicker(page)).not.toContainText("Hériter");
    const own = await apiClient.withSpace(alpha.id).get(`/agents/${scope}/${name}/model`);
    expect((await own.json()).modelId).toBe(orgDefault!.id);

    // Alpha clears it: it inherits the organization's model again.
    await pickAndSave(page, inheritOrganization, modelPath);
    await expect(modelPicker(page)).toContainText(inheritOrganization);
    const cleared = await apiClient.withSpace(alpha.id).get(`/agents/${scope}/${name}/model`);
    expect((await cleared.json()).modelId).toBeNull();
  } finally {
    await context.close();
  }
});
