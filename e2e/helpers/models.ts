// SPDX-License-Identifier: Apache-2.0

/**
 * Driving « Paramètres › Paramètres de l'organisation › Modèles »: the « Ajouter une configuration » flow and the rows of the
 * configurations, shared by the specs that add configurations and models.
 *
 * The flow is one dialog whose title follows the step: the service (and a gateway's API type and
 * base URL), then « Connecter « … » », the organization's connection, then « Choisir les modèles
 * de « … » ». The configuration is written by the first, the connection by the second, the models
 * by the third, whose listing asks with the key the second just saved (for a key connection only:
 * a skipped connection, or a subscription still being paired, leaves the listing without a key).
 * A locator by title is therefore hidden as soon as the next step's title replaces it. Only
 * buttons advance: « Connecter plus tard » skips the connection; « Fermer » (the corner ✕ too)
 * quits the flow, whereas outside it (a row's « Connecter », the standalone model list) the
 * dismiss button reads « Annuler ».
 */

import { expect, type Locator, type Page } from "@playwright/test";
import type { ApiClient } from "./api-client.ts";
import { orgPath } from "./addresses.ts";
import { selectOption } from "./select.ts";

/** The organization's « Paramètres › Paramètres de l'organisation › Modèles » page. */
export const modelsSettingsPath = (orgSlug: string): string => orgPath(orgSlug, "settings/models");
/** The page action and the first dialog's title (`modelConfigs.add.*`). */
const ADD_CONFIG = "Ajouter une configuration";
/** The first dialog's button (`modelConfigs.add.submit`). */
const NEXT = "Suivant";
/** The model list's and the key form's button (`btn.save`). */
export const SAVE = "Enregistrer";

/**
 * Open « Paramètres › Paramètres de l'organisation › Modèles », then « Ajouter une configuration », pick the service (and, for a
 * gateway, answer its endpoint), and go on; resolves to « Connecter « … » ».
 */
export async function addConfiguration(
  page: Page,
  orgSlug: string,
  service: string,
  endpoint?: { apiType: string; baseUrl: string },
): Promise<Locator> {
  await page.goto(modelsSettingsPath(orgSlug));
  // The page action; an empty list repeats it under the same name.
  await page.getByRole("button", { name: ADD_CONFIG }).first().click();
  const dialog = page.getByRole("dialog", { name: ADD_CONFIG });
  await expect(dialog).toBeVisible();

  await selectOption(page, "cfg-provider", service);
  if (endpoint) {
    await selectOption(page, "cfg-apiType", endpoint.apiType);
    await dialog.locator("#cfg-baseUrl").fill(endpoint.baseUrl);
  } else {
    // A pinned provider answers for its own endpoint: no API type, no base URL.
    await expect(dialog.locator("#cfg-apiType")).toHaveCount(0);
    await expect(dialog.locator("#cfg-baseUrl")).toHaveCount(0);
  }
  await dialog.getByRole("button", { name: NEXT, exact: true }).click();
  await expect(dialog).toBeHidden();
  const connect = connectDialog(page);
  await expect(connect).toBeVisible();
  return connect;
}

/**
 * The connect step of a new configuration, answered with an organization key (`mode` first when
 * the configuration also takes a subscription); resolves to « Choisir les modèles ».
 */
export async function connectWithKey(page: Page, apiKey: string, mode?: RegExp): Promise<Locator> {
  const connect = connectDialog(page);
  if (mode) await pickConnectMode(connect, mode);
  await connect.locator("#pk-apiKey").fill(apiKey);
  await connect.getByRole("button", { name: SAVE, exact: true }).click();
  await expect(connect).toBeHidden();
  const list = modelChoiceDialog(page);
  await expect(list).toBeVisible();
  return list;
}

/**
 * Skip the connect step of a new configuration (« Connecter plus tard »); resolves to
 * « Choisir les modèles ».
 */
export async function skipConnect(page: Page): Promise<Locator> {
  const connect = connectDialog(page);
  await connect.getByRole("button", { name: "Connecter plus tard", exact: true }).click();
  await expect(connect).toBeHidden();
  const list = modelChoiceDialog(page);
  await expect(list).toBeVisible();
  return list;
}

/** « Choisir les modèles de « … » », whichever configuration it is for. */
export function modelChoiceDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: /^Choisir les modèles de « / });
}

/** « Connecter « … » », the step that follows the service of a new configuration. */
export function connectDialog(page: Page): Locator {
  return page.getByRole("dialog", { name: /^Connecter « / });
}

/**
 * The tiles of « Comment vous connecter ? », matched on the tile title (the radio's accessible
 * name; the rest is its description). The subscription way, hence the choice itself, exists only
 * with `@appstrate/module-claude-code` in `MODULES`: every spec that picks a tile needs it.
 */
export const KEY_MODE = /^Clé API/;
export const SUBSCRIPTION_MODE = /^Abonnement Claude Code/;

/**
 * « Comment vous connecter ? », the connect step of a configuration that accepts several ways
 * (Anthropic: a key or a Claude Code subscription): pick one, by the start of its tile, and go on.
 */
export async function pickConnectMode(dialog: Locator, mode: RegExp): Promise<void> {
  await dialog.getByRole("radio", { name: mode }).click();
  await dialog.getByRole("button", { name: "Continuer", exact: true }).click();
}

/** The dialog's corner ✕, named « Fermer » like the footer dismiss. */
export function cornerClose(dialog: Locator): Locator {
  return dialog.locator('[data-slot="dialog-close"]');
}

/** The footer's « Fermer » (the connect and models steps of the add flow): not the corner ✕. */
export function footerClose(dialog: Locator): Locator {
  return dialog
    .getByRole("button", { name: "Fermer", exact: true })
    .and(dialog.locator(':not([data-slot="dialog-close"])'));
}

/** A row's « Connecter » button: its accessible name carries the configuration's label. */
export function rowConnect(row: Locator, label: string): Locator {
  return row.getByRole("button", { name: `Connecter « ${label} »`, exact: true });
}

/** The loaded body of a model list: its « Détecter les modèles » button, absent from the skeleton. */
export async function expectListLoaded(dialog: Locator): Promise<void> {
  await expect(dialog.getByRole("button", { name: "Détecter les modèles" })).toBeVisible();
}

/** The checkbox of one model in the list, matched on its id (a substring of its accessible name). */
export function modelRow(dialog: Locator, modelId: string): Locator {
  return dialog.getByRole("checkbox", { name: new RegExp(`${modelId}$`) });
}

/** Leave exactly `modelId` ticked, whatever the list started with. */
export async function tickOnly(dialog: Locator, modelId: string): Promise<void> {
  const all = dialog.getByRole("checkbox", { name: "Tout sélectionner" });
  if (!(await all.isChecked())) await all.click();
  await all.click();
  await expect(all).not.toBeChecked();
  await modelRow(dialog, modelId).click();
  await expect(modelRow(dialog, modelId)).toBeChecked();
}

/**
 * A configuration's row on the page, found by its label through its open/fold toggle: the label
 * alone can also be a connection's, a row nested in the open configuration.
 */
export function configRow(page: Page, label: string): Locator {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return page.locator("[data-row]").filter({
    has: page.getByRole("button", { name: new RegExp(`^(Ouvrir|Replier) « ${escaped} »$`) }),
  });
}

/** The org's models, as `GET /api/models` resolves them. */
export async function listModels(
  apiClient: Pick<ApiClient, "get">,
): Promise<Array<Record<string, unknown>>> {
  const res = await apiClient.get("/models");
  expect(res.status()).toBe(200);
  return (await res.json()).data as Array<Record<string, unknown>>;
}

/** The org's connections, as `GET /api/model-provider-credentials` lists them. */
export async function listConnections(
  apiClient: Pick<ApiClient, "get">,
): Promise<Array<{ id: string; config_id: string }>> {
  const res = await apiClient.get("/model-provider-credentials");
  expect(res.status()).toBe(200);
  return (await res.json()).data as Array<{ id: string; config_id: string }>;
}

/** The org's configurations, as `GET /api/model-configs` lists them. */
export async function listConfigs(
  apiClient: Pick<ApiClient, "get">,
): Promise<Array<{ id: string }>> {
  const res = await apiClient.get("/model-configs");
  expect(res.status()).toBe(200);
  return (await res.json()).data as Array<{ id: string }>;
}

/** The model `seedModel` adds unless told otherwise (a catalog id of Anthropic). */
const DEFAULT_SEED_MODEL = "claude-opus-4-5-20251101";

/**
 * Anthropic's configuration, an organization key under it and one of its models, so « Lancer »
 * is not held back for want of one. Nothing reaches the provider: the key is a row, never used.
 * `id` is the model's preset id (`PATCH /api/models/{id}`), `credentialId` the key's.
 */
export async function seedModel(
  apiClient: Pick<ApiClient, "post">,
  modelId: string = DEFAULT_SEED_MODEL,
): Promise<{ credentialId: string; configId: string; id: string; modelId: string }> {
  const credential = await apiClient.post("/model-provider-credentials", {
    providerId: "anthropic",
    api_key: "sk-ant-e2e",
  });
  expect(credential.status(), await credential.text()).toBe(201);
  const { id: credentialId, config_id: configId } = (await credential.json()) as {
    id: string;
    config_id: string;
  };
  const model = await apiClient.post("/models", { modelId, config_id: configId });
  expect(model.status(), await model.text()).toBe(201);
  return { credentialId, configId, id: (await model.json()).id as string, modelId };
}

/**
 * A gateway configuration (OpenAI-compatible) with its organization key. Without a `baseUrl` it
 * sits on a host no registry entry knows, one per label.
 */
export async function seedGateway(
  apiClient: Pick<ApiClient, "post">,
  options: { baseUrl?: string; apiKey?: string; label?: string } = {},
): Promise<{ configId: string; keyId: string; keyLabel: string; label: string }> {
  const { apiKey = "e2e-key", label = `Gateway ${Date.now()}` } = options;
  const baseUrl =
    options.baseUrl ?? `https://${label.toLowerCase().replace(/\W+/g, "-")}.internal.test/v1`;
  const config = await apiClient.post("/model-configs", {
    providerId: "openai-compatible",
    base_url: baseUrl,
    label,
  });
  expect(config.status(), await config.text()).toBe(201);
  const configId = (await config.json()).id as string;
  const key = await apiClient.post("/model-provider-credentials", {
    providerId: "openai-compatible",
    api_key: apiKey,
    config_id: configId,
  });
  expect(key.status(), await key.text()).toBe(201);
  const { id: keyId, label: keyLabel } = (await key.json()) as { id: string; label: string };
  return { configId, keyId, keyLabel, label };
}

/** « Paramètres › Paramètres de l'organisation › Modèles » with the row of the configuration `label` open; resolves to the row. */
export async function openConfigRow(page: Page, orgSlug: string, label: string): Promise<Locator> {
  await page.goto(modelsSettingsPath(orgSlug));
  const row = configRow(page, label);
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: `Ouvrir « ${label} »` }).click();
  return row;
}

/**
 * Anthropic's configuration with each member providing the connection (`provided_by: "members"`)
 * and no connection yet; returns its id. The org's Anthropic configuration, when it has one, is
 * switched to it.
 */
export async function provideModelByMembers(
  apiClient: Pick<ApiClient, "get" | "post" | "patch">,
): Promise<string> {
  const listed = await apiClient.get("/model-configs");
  expect(listed.status()).toBe(200);
  const configs = (await listed.json()).data as Array<{ id: string; providerId: string }>;
  const existing = configs.find((c) => c.providerId === "anthropic");
  if (!existing) {
    const created = await apiClient.post("/model-configs", {
      providerId: "anthropic",
      provided_by: "members",
    });
    expect(created.status(), await created.text()).toBe(201);
    return (await created.json()).id as string;
  }
  const changed = await apiClient.patch(`/model-configs/${existing.id}`, {
    provided_by: "members",
  });
  expect(changed.status(), await changed.text()).toBe(200);
  return existing.id;
}
