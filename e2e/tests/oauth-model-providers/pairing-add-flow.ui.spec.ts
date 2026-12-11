// SPDX-License-Identifier: Apache-2.0

/**
 * The connect step of « Ajouter une configuration » (« Paramètres › Paramètres de l'organisation › Modèles ») for Anthropic, which takes
 * a key or a Claude Code subscription: the subscription's pairing is shown in the same dialog
 * (the `npx @appstrate/connect-helper` command, not the API key form), « Retour » goes back to the
 * choice, « Connecter plus tard » moves on to the models and leaves the pairing alive, and closing
 * while a pairing is in flight asks first.
 *
 * Needs `@appstrate/module-claude-code` in `MODULES`, as the other pairing specs do.
 *
 * @tags @smoke
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import {
  KEY_MODE,
  SAVE,
  SUBSCRIPTION_MODE,
  addConfiguration,
  configRow,
  connectDialog,
  cornerClose,
  footerClose,
  modelChoiceDialog,
  pickConnectMode,
} from "../../helpers/models.ts";
import {
  confirmPairingGuard,
  deleteCredential,
  helperRedeem,
  pairingCommand,
  pairingGuard,
  readPairing,
} from "../../helpers/pairing.ts";
import type { Locator, Page } from "@playwright/test";

const PROVIDER = "Anthropic";

/** Open the add flow, pick the subscription and read the pairing token off the shown command. */
async function startPairing(
  page: Page,
  orgSlug: string,
): Promise<{ dialog: Locator; token: string }> {
  await addConfiguration(page, orgSlug, PROVIDER);
  const dialog = connectDialog(page);
  await pickConnectMode(dialog, SUBSCRIPTION_MODE);

  // The pairing replaces the choice in the same dialog: the helper's command, no tiles.
  const { token } = await readPairing(dialog);
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  return { dialog, token };
}

test.describe("Add a configuration — subscription pairing", () => {
  test("shows the pairing in the connect step, returns to the choice, and skips the connection", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { dialog } = await startPairing(page, browserCtx.org.orgSlug);

    // « Retour » is the way back to the tiles.
    await dialog.getByRole("button", { name: "Retour", exact: true }).click();
    await expect(dialog.getByRole("radio", { name: SUBSCRIPTION_MODE })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: KEY_MODE })).toBeVisible();

    // Pick it again, then leave the connection for later: the models follow.
    await pickConnectMode(dialog, SUBSCRIPTION_MODE);
    await expect(pairingCommand(dialog)).toBeVisible({ timeout: 15_000 });
    await dialog.getByRole("button", { name: "Connecter plus tard", exact: true }).click();

    await expect(modelChoiceDialog(page)).toBeVisible();
  });

  test("« Connecter plus tard » leaves the pairing alive: the helper still connects the configuration", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const { dialog, token } = await startPairing(page, browserCtx.org.orgSlug);
    await dialog.getByRole("button", { name: "Connecter plus tard", exact: true }).click();

    const list = modelChoiceDialog(page);
    await expect(list).toBeVisible();
    await list.getByRole("button", { name: SAVE, exact: true }).click();
    await expect(list).toBeHidden();

    // Saved without a connection: the configuration waits for one.
    const row = configRow(page, PROVIDER);
    await expect(row.getByText("À connecter", { exact: true })).toBeVisible();

    // The helper, started from the command shown, still redeems: the pairing was not dropped.
    const { credentialId } = await helperRedeem(page, token);
    try {
      await expect(row.getByText("À connecter", { exact: true })).toHaveCount(0, {
        timeout: 15_000,
      });
    } finally {
      await deleteCredential(apiClient, credentialId);
    }
  });

  test("closing while a pairing is in flight asks first, and confirming ends the flow", async ({
    authedPage: page,
    browserCtx,
  }) => {
    // The corner ✕, then the footer's « Fermer » (the add flow's dismiss): both go through the guard.
    for (const close of [cornerClose, footerClose]) {
      const { dialog } = await startPairing(page, browserCtx.org.orgSlug);
      await close(dialog).click();

      // Asked first: the pairing is still shown behind the guard (which hides the dialog from
      // the accessibility tree, so it is found by its command, not by its role).
      await expect(pairingGuard(page)).toBeVisible();
      await expect(pairingCommand(page)).toBeVisible();
      await confirmPairingGuard(page, dialog);

      // The flow is over: neither the connect nor the model step follows.
      await expect(connectDialog(page)).toHaveCount(0);
      await expect(modelChoiceDialog(page)).toHaveCount(0);
    }
  });
});
