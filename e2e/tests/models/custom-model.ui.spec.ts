// SPDX-License-Identifier: Apache-2.0

/**
 * Adding a gateway configuration and its models from org settings → Modèles, against a mock
 * endpoint this spec serves itself: an OpenAI-shaped listing (`GET <baseUrl>/models`, Bearer) and
 * an Anthropic-shaped one (`GET <baseUrl>/v1/models`, `x-api-key`). A new configuration detects
 * with the key its connect step just saved, or, that step left, a key typed for the one request;
 * a saved one with its own. The mock is a loopback `node:http` server, which
 * `playwright.config.ts` allows via `EGRESS_ALLOW_INTERNAL_HOSTS`.
 *
 * @tags @smoke
 */

import { createServer, type Server } from "node:http";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import {
  SAVE,
  addConfiguration,
  connectWithKey,
  expectListLoaded,
  listConnections,
  listModels,
  modelChoiceDialog,
  modelRow,
  openConfigRow,
  seedGateway,
  skipConnect,
} from "../../helpers/models.ts";
import type { Locator, Page } from "@playwright/test";

const GOOD_KEY = "e2e-good-key";
/** The single picker row every overridable endpoint collapses into (`models.form.customEndpoint`). */
const CUSTOM_ENDPOINT = "Endpoint personnalisé";
/** Registry display names of the two custom-endpoint entries, the "Type d'API" options. */
const OPENAI_TYPE = "OpenAI-compatible (custom)";
const ANTHROPIC_TYPE = "Anthropic-compatible (custom)";

/**
 * What the default path serves. `gpt-4o` is described by Pi's model registry
 * and `qwen3:8b` by the listing itself (`context_length`) — between them every
 * row provenance the list can show.
 */
const CATALOG_MODEL = "gpt-4o";
const SERVED_MODEL = "qwen3:8b";
const SERVED_CONTEXT = 32768;
const ANTHROPIC_MODEL = "claude-x";

/**
 * A second OpenAI-shaped path serving one model the platform accepts and one it refuses
 * (`POST /api/models/apply` rejects `maxTokens >= contextWindow`).
 */
const SPLIT_PATH = "/split/v1";
const ADDABLE_MODEL = "local-small";
const REFUSED_MODEL = "local-overflow";

let server: Server;
/** Mock origin without a path — each test appends what its API shape expects. */
let mockOrigin: string;

test.beforeAll(async () => {
  server = createServer((req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    // One host, two wire formats: the platform appends `/models` to an
    // OpenAI-shaped base URL (typed with `/v1`) and `/v1/models` to an
    // Anthropic-shaped one (typed without), so the auth header is what tells
    // the two callers apart. The path only picks which listing to answer with.
    if (req.headers.authorization === `Bearer ${GOOD_KEY}`) {
      json(200, {
        data: (req.url ?? "").startsWith(SPLIT_PATH)
          ? [
              { id: ADDABLE_MODEL },
              { id: REFUSED_MODEL, context_length: 4096, max_output_tokens: 8192 },
            ]
          : [{ id: CATALOG_MODEL }, { id: SERVED_MODEL, context_length: SERVED_CONTEXT }],
      });
      return;
    }
    if (req.headers["x-api-key"] === GOOD_KEY) {
      json(200, { data: [{ id: ANTHROPIC_MODEL }] });
      return;
    }
    json(401, { error: { message: "bad key" } });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("mock server has no port");
  mockOrigin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

/**
 * Open « Ajouter une configuration » on the custom-endpoint path, connect `apiKey` as the
 * organization's key and land on the model list, which detects with it (no key field). Defaults:
 * the OpenAI-shaped mock with its good key. The API shape is always picked explicitly (the
 * pre-selected entry is whichever the registry lists first).
 */
async function openCustomEndpointList(
  page: Page,
  orgSlug: string,
  {
    baseUrl = `${mockOrigin}/v1`,
    apiKey = GOOD_KEY,
    apiType = OPENAI_TYPE,
  }: { baseUrl?: string; apiKey?: string; apiType?: string } = {},
): Promise<Locator> {
  await addConfiguration(page, orgSlug, CUSTOM_ENDPOINT, { apiType, baseUrl });
  const dialog = await connectWithKey(page, apiKey);
  // Past the loading skeleton, or the absent key field proves nothing.
  await expectListLoaded(dialog);
  await expect(dialog.locator("#model-choice-key")).toHaveCount(0);
  return dialog;
}

/** Open a seeded configuration's row, then its model list. */
async function openSavedList(page: Page, orgSlug: string, label: string): Promise<Locator> {
  const row = await openConfigRow(page, orgSlug, label);
  await row.getByRole("button", { name: "Choisir les modèles" }).click();
  const dialog = modelChoiceDialog(page);
  await expect(dialog).toBeVisible();
  // The configuration's key detects: none is asked for (once the list has loaded).
  await expectListLoaded(dialog);
  await expect(dialog.locator("#model-choice-key")).toHaveCount(0);
  return dialog;
}

/**
 * « Ajouter un identifiant de modèle »: type an id on the list's last line, optionally set the
 * limits the endpoint cannot publish, and add it to the list.
 */
async function addTypedModel(
  dialog: Locator,
  modelId: string,
  capabilities?: { contextWindow: string; image: boolean },
): Promise<void> {
  await dialog.getByRole("button", { name: "Ajouter un identifiant de modèle" }).click();
  await dialog.getByLabel("Modèle", { exact: true }).fill(modelId);
  if (capabilities) {
    // Nothing describes a typed-in id, so the limits are a question only the operator can
    // answer; the toggle starts off, showing the fallback chain rather than empty fields.
    await expect(dialog.locator("#mdl-ctx")).toBeHidden();
    await dialog
      .getByRole("checkbox", { name: "Définir moi-même les limites et capacités" })
      .click();
    await dialog.getByLabel("Fenêtre de contexte").fill(capabilities.contextWindow);
    if (capabilities.image) await dialog.getByRole("checkbox", { name: "Image" }).click();
  }
  await dialog.getByRole("button", { name: "Ajouter à la liste" }).click();
}

async function detect(dialog: Locator, count: number): Promise<void> {
  await dialog.getByRole("button", { name: "Détecter les modèles" }).click();
  await expect(
    dialog.getByText(count === 1 ? "1 modèle détecté" : `${count} modèles détectés`),
  ).toBeVisible();
}

/** Save the model list of a new configuration, its last step. */
async function saveNewList(dialog: Locator): Promise<void> {
  await dialog.getByRole("button", { name: SAVE, exact: true }).click();
  await expect(dialog).toBeHidden();
}

test.describe("Custom endpoint model — UI", () => {
  test("connects the key, discovers an OpenAI-shaped endpoint's models with it, saves them all in one batch", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const dialog = await openCustomEndpointList(page, browserCtx.org.orgSlug);

    await detect(dialog, 2);
    // Everything detected starts ticked.
    await expect(dialog.getByRole("checkbox", { name: "Tout sélectionner" })).toBeChecked();
    await expect(modelRow(dialog, CATALOG_MODEL)).toBeChecked();
    await expect(modelRow(dialog, SERVED_MODEL)).toBeChecked();
    await saveNewList(dialog);

    const models = await listModels(apiClient);
    expect(models.find((m) => m.modelId === CATALOG_MODEL)).toBeDefined();
    const created = models.find((m) => m.modelId === SERVED_MODEL);
    // Every capability is written from the listing itself — the catalog does
    // not know this id, so the context window can only be the published hint.
    expect(created).toMatchObject({
      label: SERVED_MODEL,
      modelId: SERVED_MODEL,
      contextWindow: SERVED_CONTEXT,
      apiShape: "openai-completions",
      base_url: `${mockOrigin}/v1`,
    });
    // The key joined the configuration the models belong to.
    const keys = await listConnections(apiClient);
    expect(created).toBeDefined();
    expect(keys.filter((k) => k.config_id === created!.config_id)).toHaveLength(1);
  });

  test("keeps the dialog open on a refused batch, then saves the rest once the refused model is unchecked", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const dialog = await openCustomEndpointList(page, browserCtx.org.orgSlug, {
      baseUrl: `${mockOrigin}${SPLIT_PATH}`,
    });
    await detect(dialog, 2);

    // Phase 1: the batch is one `POST /api/models/apply`, atomic. While it is in flight the list
    // cannot move; the refusal names the model at fault, and since nothing was written every row
    // stays checked.
    const pendingRequest = Promise.withResolvers<void>();
    const releaseRequest = Promise.withResolvers<void>();
    await page.route("**/api/models/apply", async (route) => {
      if (route.request().method() === "POST") {
        pendingRequest.resolve();
        await releaseRequest.promise;
      }
      await route.continue();
    });
    await dialog.getByRole("button", { name: SAVE, exact: true }).click();
    await pendingRequest.promise;
    try {
      await expect(modelRow(dialog, REFUSED_MODEL)).toBeDisabled();
    } finally {
      releaseRequest.resolve();
    }
    await expect(dialog.getByText(`Impossible de terminer pour : ${REFUSED_MODEL}`)).toBeVisible();
    await page.unroute("**/api/models/apply");
    await expect(modelRow(dialog, REFUSED_MODEL)).toBeChecked();
    await expect(modelRow(dialog, ADDABLE_MODEL)).toBeChecked();
    const afterRefusal = await listModels(apiClient);
    expect(afterRefusal.find((m) => m.modelId === ADDABLE_MODEL)).toBeUndefined();
    expect(afterRefusal.find((m) => m.modelId === REFUSED_MODEL)).toBeUndefined();

    // Phase 2: unchecking the refused model and submitting again saves the rest.
    const applied: Array<{ add: Array<{ modelId: string }> }> = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/models/apply") && request.method() === "POST") {
        applied.push(request.postDataJSON());
      }
    });
    await modelRow(dialog, REFUSED_MODEL).uncheck();
    await saveNewList(dialog);

    expect(applied.map((body) => body.add.map((entry) => entry.modelId))).toEqual([
      [ADDABLE_MODEL],
    ]);
    const models = await listModels(apiClient);
    expect(models.filter((m) => m.modelId === ADDABLE_MODEL)).toHaveLength(1);
    expect(models.find((m) => m.modelId === REFUSED_MODEL)).toBeUndefined();
  });

  test("detects through the configuration's saved key", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    // Seeded over the API rather than by running the flow: what this test
    // covers is the configuration's own model list, not its creation.
    const { configId, label } = await seedGateway(apiClient, {
      baseUrl: `${mockOrigin}/v1`,
      apiKey: GOOD_KEY,
    });

    const dialog = await openSavedList(page, browserCtx.org.orgSlug, label);
    await detect(dialog, 2);
    // A saved configuration lists what is already its own ticked; nothing else is.
    await expect(modelRow(dialog, SERVED_MODEL)).not.toBeChecked();
    await modelRow(dialog, SERVED_MODEL).click();
    await dialog.getByRole("button", { name: SAVE, exact: true }).click();

    await expect(dialog).toBeHidden();
    const created = (await listModels(apiClient)).find((m) => m.modelId === SERVED_MODEL);
    expect(created).toMatchObject({ config_id: configId, base_url: `${mockOrigin}/v1` });
  });

  test("reports a key the endpoint rejects", async ({ authedPage: page, browserCtx }) => {
    const dialog = await openCustomEndpointList(page, browserCtx.org.orgSlug, {
      apiKey: "e2e-wrong-key",
    });

    await dialog.getByRole("button", { name: "Détecter les modèles" }).click();
    await expect(dialog.getByText("Clé refusée par le endpoint.")).toBeVisible();
  });

  test("left unconnected, detects with a key typed for the one request", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    await addConfiguration(page, browserCtx.org.orgSlug, CUSTOM_ENDPOINT, {
      apiType: OPENAI_TYPE,
      baseUrl: `${mockOrigin}/v1`,
    });
    const dialog = await skipConnect(page);
    await dialog.locator("#model-choice-key").fill("e2e-wrong-key");

    await dialog.getByRole("button", { name: "Détecter les modèles" }).click();
    await expect(dialog.getByText("Clé refusée par le endpoint.")).toBeVisible();
    await dialog.locator("#model-choice-key").fill(GOOD_KEY);
    await detect(dialog, 2);
    await saveNewList(dialog);
    // The typed key served the one listing and was never saved.
    const created = (await listModels(apiClient)).find((m) => m.modelId === SERVED_MODEL);
    expect(created).toBeDefined();
    const keys = await listConnections(apiClient);
    expect(keys.filter((k) => k.config_id === created!.config_id)).toHaveLength(0);
  });

  // An endpoint that publishes no listing gets its models by typing their ids: the last line of
  // the list, « Ajouter un identifiant de modèle », opens the model form's manual fields, and the
  // id typed joins the list, ticked. Nothing is detected here: the endpoint is never asked.
  test("saves a manually typed model id and lets the server name the row", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const dialog = await openCustomEndpointList(page, browserCtx.org.orgSlug);

    await addTypedModel(dialog, "llama3", { contextWindow: "32768", image: true });
    await expect(modelRow(dialog, "llama3")).toBeChecked();
    await saveNewList(dialog);

    const created = (await listModels(apiClient)).find((m) => m.modelId === "llama3");
    // No name typed: the server names the row after the id. The limits are the operator's own.
    expect(created).toMatchObject({
      label: "llama3",
      modelId: "llama3",
      input: ["text", "image"],
      contextWindow: 32768,
    });
  });

  test("adds a typed model id to a saved configuration", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const { configId, label } = await seedGateway(apiClient, {
      baseUrl: `${mockOrigin}/v1`,
      apiKey: GOOD_KEY,
    });

    const dialog = await openSavedList(page, browserCtx.org.orgSlug, label);
    await addTypedModel(dialog, "mistral-local");
    await dialog.getByRole("button", { name: SAVE, exact: true }).click();

    await expect(dialog).toBeHidden();
    const created = (await listModels(apiClient)).find((m) => m.modelId === "mistral-local");
    expect(created).toMatchObject({ config_id: configId, label: "mistral-local" });
  });

  test("discovers an Anthropic-shaped endpoint's models", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    // No `/v1`: the platform appends `/v1/models` for this shape.
    const dialog = await openCustomEndpointList(page, browserCtx.org.orgSlug, {
      baseUrl: mockOrigin,
      apiKey: GOOD_KEY,
      apiType: ANTHROPIC_TYPE,
    });

    await detect(dialog, 1);
    await expect(modelRow(dialog, ANTHROPIC_MODEL)).toBeChecked();
    await saveNewList(dialog);

    const created = (await listModels(apiClient)).find((m) => m.modelId === ANTHROPIC_MODEL);
    expect(created).toMatchObject({
      modelId: ANTHROPIC_MODEL,
      apiShape: "anthropic-messages",
    });
  });
});
