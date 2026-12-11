// SPDX-License-Identifier: Apache-2.0

/**
 * Driving the OAuth model-provider pairing flow in a browser spec: the dashboard
 * through the real UI, the helper through the bearer route it posts to.
 * `claude-code` needs no identity claim, so the synthetic redeem body stays minimal.
 */

import { expect, type APIResponse, type Locator, type Page } from "@playwright/test";
import type { ApiClient } from "./api-client.ts";
import { orgPath } from "./addresses.ts";
import { SUBSCRIPTION_MODE, cornerClose, pickConnectMode, rowConnect } from "./models.ts";

/**
 * A personal subscription is added from « Paramètres › Moi ici › Mes clés de modèles » of the organization,
 * on the row of the configuration it joins (« Connecter », then the subscription among its ways to
 * connect).
 */
export const myModelsPath = (orgSlug: string): string => orgPath(orgSlug, "me/models");
export const STORAGE_KEY = "appstrate:web:pendingPairings";
export const SUCCESS_TOAST = "Abonnement connecté avec succès";
/** The label the simulated helper names the credential with. */
const CREDENTIAL_LABEL = "E2E pairing";

const PROVIDER_ID = "claude-code";
/** Any provider but the pairing's: the redeem route refuses the mismatch. */
const OTHER_PROVIDER_ID = "codex";

/** The configuration a `claude-code` subscription joins: its family's, Anthropic. */
const CONFIG_LABEL = "Anthropic";
const CREDENTIAL_DIALOG = `Connecter « ${CONFIG_LABEL} »`;
const CONFIRM_DIALOG = "Fermer la fenêtre de connexion ?";

interface DisplayedPairing {
  token: string;
  command: string;
}

/**
 * The Anthropic configuration's row on the « Paramètres › Moi ici › Mes clés de modèles » page, where a Claude Code subscription is
 * paired: one line per configuration, found by its title (it has no open/fold toggle).
 */
export function anthropicRow(page: Page): Locator {
  return page.locator("[data-row]").filter({ has: page.getByTitle(CONFIG_LABEL, { exact: true }) });
}

export function credentialDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: CREDENTIAL_DIALOG });
}

/**
 * Opens the pairing modal from the configuration's row (« Connecter », then the subscription) and
 * returns the command it shows: a fresh mint, or the pending pairing it resumes.
 */
export async function openPairingModal(page: Page): Promise<DisplayedPairing> {
  await rowConnect(anthropicRow(page), CONFIG_LABEL).click();
  const dialog = credentialDialog(page);
  await pickConnectMode(dialog, SUBSCRIPTION_MODE);

  return readPairing(dialog);
}

/**
 * The helper's command a pairing view shows. The view holds other inline code (the `node -v`
 * check): the command is picked by its text.
 */
export function pairingCommand(dialog: Locator | Page): Locator {
  return dialog.locator("code", { hasText: "npx @appstrate/connect-helper" });
}

/** Waits for the pairing's command (minted on open) and reads its bearer token off it. */
export async function readPairing(dialog: Locator): Promise<DisplayedPairing> {
  const code = pairingCommand(dialog);
  await expect(code).toBeVisible({ timeout: 15_000 });
  const command = (await code.innerText()).trim();
  const token = command.match(/appp_[\w.-]+/)?.[0];
  expect(token, `bearer token parsed from "${command}"`).toBeTruthy();
  return { token: token as string, command };
}

/** The guard shown when a pairing in flight is closed: an alert dialog, no ✕ of its own. */
export function pairingGuard(page: Page): Locator {
  return page.getByRole("alertdialog", { name: CONFIRM_DIALOG });
}

/** Confirm the guard (its « Fermer » is its confirm button) and wait for the dialog to be gone. */
export async function confirmPairingGuard(page: Page, dialog: Locator): Promise<void> {
  const guard = pairingGuard(page);
  await expect(guard).toBeVisible();
  await guard.getByRole("button", { name: "Fermer", exact: true }).click();
  await expect(dialog).toBeHidden();
}

/** Closes the modal through its corner ✕ while a pairing is in flight, then confirms the guard. */
export async function closePairingModal(page: Page): Promise<void> {
  await cornerClose(credentialDialog(page)).click();
  await confirmPairingGuard(page, credentialDialog(page));
}

function postRedeem(
  page: Page,
  token: string,
  providerId: string,
  email = `pairing-${Date.now()}@example.test`,
): Promise<APIResponse> {
  return page.request.post("/api/model-providers-oauth/pair/redeem", {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    data: {
      providerId,
      label: CREDENTIAL_LABEL,
      access_token: `fake-${providerId}-access`,
      refresh_token: `fake-${providerId}-refresh`,
      expiresAt: Date.now() + 3_600_000,
      email,
    },
  });
}

/** The credential the helper stored, and the account it names: what the row then reads. */
export async function helperRedeem(
  page: Page,
  token: string,
): Promise<{ credentialId: string; email: string }> {
  const email = `pairing-${Date.now()}@example.test`;
  const res = await postRedeem(page, token, PROVIDER_ID, email);
  expect(res.status()).toBe(200);
  const { credentialId } = (await res.json()) as { credentialId: string };
  return { credentialId, email };
}

/** The token is spent, no credential is created, and the pairing reads `failed`. */
export async function helperRedeemRefused(page: Page, token: string): Promise<void> {
  const res = await postRedeem(page, token, OTHER_PROVIDER_ID);
  expect(res.status()).toBe(400);
}

/** `null` once the list is empty. */
export async function readStore(page: Page): Promise<string | null> {
  return page.evaluate((key) => localStorage.getItem(key), STORAGE_KEY);
}

export async function deleteCredential(apiClient: ApiClient, credentialId: string): Promise<void> {
  const del = await apiClient.delete(`/model-provider-credentials/${credentialId}`);
  expect([204, 404]).toContain(del.status());
}
