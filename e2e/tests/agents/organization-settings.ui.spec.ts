// SPDX-License-Identifier: Apache-2.0

/**
 * The agent's model, set for the whole organization from « Tous les espaces » (#2542), the level
 * « Niveau » shows as « Organisation »: the pick is written at the organization level
 * (`PATCH /api/org-packages/{scope}/{name}/settings`), a space that picks its own model folds under
 * « Remplacé dans N espaces » until « Rétablir » clears it, and a space that picks none reads the
 * organization's pick as what it inherits, named by its inherit option.
 *
 * Nothing reaches a model provider: the keys are rows, never used.
 */

import type { Page } from "@playwright/test";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { activatePackageInSpace, createAgent, createSpace } from "../../helpers/seed.ts";
import { createOverviewContext } from "../../helpers/overview.ts";
import { listModels, seedModel } from "../../helpers/models.ts";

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

test("the organization's model is set from « Tous les espaces », overridden by a space, reverted, and inherited", async ({
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const { orgId, orgSlug } = browserCtx.org;
  const scope = `@${orgSlug}`;
  const name = `org-model-${Date.now().toString(36)}`;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  // Authored in Alpha (its home), activated in Beta.
  await createAgent(apiClient.withSpace(alpha.id), scope, name);
  await activatePackageInSpace(orgOnlyClient, beta.id, `${scope}/${name}`);

  const { configId } = await seedModel(apiClient);
  const second = await apiClient.post("/models", { modelId: SECOND_MODEL, config_id: configId });
  expect(second.status(), await second.text()).toBe(201);
  const models = (await listModels(apiClient)).filter((m) => m.source !== "built-in");
  const orgDefault = models.find((m) => m.is_default === true);
  const picked = models.find((m) => m.is_default !== true);
  expect(orgDefault, "the org's default model").toBeDefined();
  expect(picked, "a second model to pick").toBeDefined();
  const pickedLabel = String(picked!.label);
  const settingsPath = `/api/org-packages/${scope}/${name}/settings`;
  const settingsUrl = `/agents/${scope}/${name}?agentSettings=model#settings`;

  // The hidden working space is Alpha, where the agent is placed: the page stays where it is.
  const overview = await createOverviewContext(browser, browserCtx.auth, orgId, alpha.id);
  const page = await overview.newPage();
  try {
    await page.goto(settingsUrl);
    await expect(page.getByTestId("settings-level-select")).toContainText("Organisation");
    const picker = modelPicker(page);
    await expect(picker).toBeVisible();

    // The organization's pick is written at the organization level, and read back after a reload.
    await picker.click();
    await page.getByRole("option", { name: new RegExp(pickedLabel) }).click();
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" && pathOf(response.url()) === settingsPath,
    );
    await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
    const response = await saved;
    expect(response.status(), await response.text()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({ modelId: picked!.id });
    await page.reload();
    await expect(modelPicker(page)).toContainText(pickedLabel);
    await expect(page.getByTestId("org-overrides-model")).toHaveCount(0);

    // Beta picks its own model: it replaces the organization's, and is listed as doing so.
    const own = await apiClient
      .withSpace(beta.id)
      .patch(`/agents/${scope}/${name}/model`, { modelId: orgDefault!.id, generation: null });
    expect(own.status(), await own.text()).toBe(200);
    await page.reload();
    const overridden = page.getByTestId("org-overrides-model");
    await expect(overridden).toContainText("Remplacé dans 1 espace");
    await expect(overridden).not.toContainText("Remplacé dans 1 espaces");
    // Folded until opened.
    const betaLine = page.getByTestId(`org-override-${beta.id}`);
    await expect(betaLine).toBeHidden();
    await overridden.getByRole("button", { name: "Remplacé dans 1 espace" }).click();
    await expect(betaLine).toBeVisible();
    await expect(betaLine).toContainText(beta.name);

    // « Rétablir » asks first, naming Beta, then clears its pick: the line goes, and Beta holds none.
    await betaLine.getByRole("button", { name: /^Rétablir/ }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText(beta.name);
    await confirm.getByRole("button", { name: "Rétablir", exact: true }).click();
    await expect(page.getByTestId("org-overrides-model")).toHaveCount(0);
    const beforeRevert = await apiClient.withSpace(beta.id).get(`/agents/${scope}/${name}/model`);
    expect((await beforeRevert.json()).modelId).toBeNull();
  } finally {
    await overview.close();
  }

  // Inside Alpha, which picks none, the inherited row names the organization's model.
  const inSpace = await createAuthedContext(browser, browserCtx.auth, orgId, alpha.id);
  const spacePage = await inSpace.newPage();
  try {
    await spacePage.goto(settingsUrl);
    const picker = modelPicker(spacePage);
    await expect(picker).toContainText(`Hériter de l’organisation (${pickedLabel})`);
    // The inherit option names it: no line under the field repeats it.
    await expect(spacePage.getByTestId("setting-source-model")).toHaveCount(0);
    await picker.click();
    await expect(
      spacePage.getByRole("option", {
        name: new RegExp(`Hériter de l’organisation \\(${pickedLabel}\\)`),
      }),
    ).toBeVisible();
  } finally {
    await inSpace.close();
  }
});
