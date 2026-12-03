// SPDX-License-Identifier: Apache-2.0

/**
 * The connect step of « Ajouter une configuration » (Settings › Models) for Anthropic, which takes
 * a key or a Claude Code subscription: the subscription's pairing is shown in the same dialog
 * (the `npx @appstrate/connect-helper` command, not the API key form), « Retour » goes back to the
 * choice, and « Connecter plus tard » moves on to the models.
 *
 * Needs `@appstrate/module-claude-code` in `MODULES`, as the other pairing specs do.
 *
 * @tags @smoke
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addConfiguration, connectDialog, modelChoiceDialog } from "../../helpers/models.ts";

const SUBSCRIPTION = /^Abonnement Claude Code/;

test.describe("Add a configuration — subscription pairing", () => {
  test("shows the pairing in the connect step, returns to the choice, and skips the connection", async ({
    authedPage: page,
  }) => {
    await addConfiguration(page, "Anthropic");
    const dialog = connectDialog(page);

    await dialog.getByRole("radio", { name: SUBSCRIPTION }).click();
    await dialog.getByRole("button", { name: "Continuer", exact: true }).click();

    // The pairing replaces the choice in the same dialog: no key form, the helper's command.
    await expect(dialog.locator("code")).toContainText("npx @appstrate/connect-helper", {
      timeout: 15_000,
    });
    await expect(dialog.locator("#pk-apiKey")).toHaveCount(0);

    // « Retour » is the way back to the tiles.
    await dialog.getByRole("button", { name: "Retour", exact: true }).click();
    await expect(dialog.getByRole("radio", { name: SUBSCRIPTION })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: /^Clé API/ })).toBeVisible();

    // Pick it again, then leave the connection for later: the models follow.
    await dialog.getByRole("radio", { name: SUBSCRIPTION }).click();
    await dialog.getByRole("button", { name: "Continuer", exact: true }).click();
    await expect(dialog.locator("code")).toContainText("npx @appstrate/connect-helper", {
      timeout: 15_000,
    });
    await dialog.getByRole("button", { name: "Connecter plus tard", exact: true }).click();

    await expect(modelChoiceDialog(page)).toBeVisible();
  });
});
