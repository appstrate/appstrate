// SPDX-License-Identifier: Apache-2.0

/**
 * The connect step of « Ajouter une configuration » (Settings › Models) for Anthropic, which takes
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
  pairingGuard,
} from "../../helpers/pairing.ts";
import type { Locator, Page } from "@playwright/test";

const PROVIDER = "Anthropic";

/** Open the add flow, pick the subscription and read the pairing token off the shown command. */
async function startPairing(page: Page): Promise<{ dialog: Locator; token: string }> {
  await addConfiguration(page, PROVIDER);
  const dialog = connectDialog(page);
  await pickConnectMode(dialog, SUBSCRIPTION_MODE);

  // The pairing replaces the choice in the same dialog: no tiles, the helper's command.
  const code = dialog.locator("code");
  await expect(code).toContainText("npx @appstrate/connect-helper", { timeout: 15_000 });
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  const command = (await code.innerText()).trim();
  const token = command.match(/appp_[\w.-]+/)?.[0];
  expect(token, `bearer token parsed from "${command}"`).toBeTruthy();
  return { dialog, token: token as string };
}

test.describe("Add a configuration — subscription pairing", () => {
  test("shows the pairing in the connect step, returns to the choice, and skips the connection", async ({
    authedPage: page,
  }) => {
    const { dialog } = await startPairing(page);

    // « Retour » is the way back to the tiles.
    await dialog.getByRole("button", { name: "Retour", exact: true }).click();
    await expect(dialog.getByRole("radio", { name: SUBSCRIPTION_MODE })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: KEY_MODE })).toBeVisible();

    // Pick it again, then leave the connection for later: the models follow.
    await pickConnectMode(dialog, SUBSCRIPTION_MODE);
    await expect(dialog.locator("code")).toContainText("npx @appstrate/connect-helper", {
      timeout: 15_000,
    });
    await dialog.getByRole("button", { name: "Connecter plus tard", exact: true }).click();

    await expect(modelChoiceDialog(page)).toBeVisible();
  });

  test("« Connecter plus tard » leaves the pairing alive: the helper still connects the configuration", async ({
    authedPage: page,
    apiClient,
  }) => {
    const { dialog, token } = await startPairing(page);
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
  }) => {
    // The corner ✕, then the footer's « Fermer » (the add flow's dismiss): both go through the guard.
    for (const close of [cornerClose, footerClose]) {
      const { dialog } = await startPairing(page);
      await close(dialog).click();

      // Asked first: the pairing is still shown behind the guard (which hides the dialog from
      // the accessibility tree, so it is found by its command, not by its role).
      await expect(pairingGuard(page)).toBeVisible();
      await expect(
        page.locator("code", { hasText: "npx @appstrate/connect-helper" }),
      ).toBeVisible();
      await confirmPairingGuard(page, dialog);

      // The flow is over: neither the connect nor the model step follows.
      await expect(connectDialog(page)).toHaveCount(0);
      await expect(modelChoiceDialog(page)).toHaveCount(0);
    }
  });
});
