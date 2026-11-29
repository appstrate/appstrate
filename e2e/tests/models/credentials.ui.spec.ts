// SPDX-License-Identifier: Apache-2.0

/**
 * Org settings → Modèles: a configuration's row, and the connections it holds once open. A
 * connection is deleted from its own menu, a configuration (its connections and models with it)
 * from the row's.
 *
 * Nothing here talks to a model provider: the keys are rows, never used.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import {
  MODELS_SETTINGS_PATH,
  configRow,
  openConfigRow,
  seedGateway,
  seedModel,
} from "../../helpers/models.ts";

const DELETE = "Supprimer";

test.describe("Model configurations — UI", () => {
  test("shows a gateway's row, and its organization connection once open", async ({
    authedPage: page,
    apiClient,
  }) => {
    const { keyLabel, label } = await seedGateway(apiClient);

    const row = await openConfigRow(page, label);
    await expect(row.getByText("Active", { exact: true }).first()).toBeVisible();
    await expect(row.getByTitle(keyLabel, { exact: true })).toBeVisible();
  });

  test("deletes a connection from its menu, and leaves the others alone", async ({
    authedPage: page,
    apiClient,
  }) => {
    const { keyLabel, label } = await seedGateway(apiClient);
    const other = await seedModel(apiClient);

    const row = await openConfigRow(page, label);
    await row.getByRole("button", { name: `Actions de la connexion « ${keyLabel} »` }).click();
    await page.getByRole("menuitem", { name: DELETE }).click();
    const dialog = page.getByRole("alertdialog", { name: "Supprimer la connexion ?" });
    await expect(dialog.getByText(`Supprimer la connexion « ${keyLabel} » ?`)).toBeVisible();
    await dialog.getByRole("button", { name: DELETE, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(row.getByTitle(keyLabel, { exact: true })).toHaveCount(0);
    await expect(row.getByText("À connecter", { exact: true })).toBeVisible();

    const keys = (await (await apiClient.get("/model-provider-credentials")).json()).data as Array<{
      id: string;
    }>;
    expect(keys.find((k) => k.id === other.credentialId)).toBeDefined();
  });

  test("deletes a configuration with its connections", async ({ authedPage: page, apiClient }) => {
    const { configId, keyId, label } = await seedGateway(apiClient);

    await page.goto(MODELS_SETTINGS_PATH);
    const row = configRow(page, label);
    await row.getByRole("button", { name: `Actions de « ${label} »` }).click();
    await page.getByRole("menuitem", { name: DELETE }).click();
    const dialog = page.getByRole("alertdialog", { name: "Supprimer la configuration ?" });
    await dialog.getByRole("button", { name: DELETE, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(configRow(page, label)).toHaveCount(0);

    const configs = (await (await apiClient.get("/model-configs")).json()).data as Array<{
      id: string;
    }>;
    expect(configs.find((c) => c.id === configId)).toBeUndefined();
    const keys = (await (await apiClient.get("/model-provider-credentials")).json()).data as Array<{
      id: string;
    }>;
    expect(keys.find((k) => k.id === keyId)).toBeUndefined();
  });
});
