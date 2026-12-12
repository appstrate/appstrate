// SPDX-License-Identifier: Apache-2.0

/**
 * The settings of the models that are one control each, written at once, then read back through
 * the API: the organization's default model (« Paramètres › Paramètres de l'organisation › Modèles », « Modèle par défaut »), who
 * provides a configuration's connection (refused while the side being left holds one), and a
 * member connecting a personal API key from « Paramètres › Moi ici › Mes clés de modèles ».
 *
 * Nothing here talks to a model provider: the keys are rows, never used.
 *
 * Needs `@appstrate/module-claude-code` in `MODULES`: the member's connect step asks between a key
 * and a subscription (`KEY_MODE`).
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import {
  KEY_MODE,
  modelsSettingsPath,
  SAVE,
  configRow,
  listModels,
  pickConnectMode,
  provideModelByMembers,
  rowConnect,
  seedModel,
} from "../../helpers/models.ts";
import { createOrgOnlyClient, type ApiClient } from "../../helpers/api-client.ts";
import { registerUser } from "../../helpers/seed.ts";
import { myModelsPath } from "../../helpers/pairing.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";

/** An id the catalog carries for Anthropic, beside the one `seedModel` adds. */
const SECOND_MODEL = "claude-opus-4-7";

async function configuration(
  apiClient: Pick<ApiClient, "get">,
  configId: string,
): Promise<{ provided_by: "organization" | "members" }> {
  const res = await apiClient.get("/model-configs");
  expect(res.status()).toBe(200);
  const configs = (await res.json()).data as Array<{
    id: string;
    provided_by: "organization" | "members";
  }>;
  const found = configs.find((c) => c.id === configId);
  expect(found).toBeDefined();
  return found!;
}

test.describe("Model settings — UI", () => {
  test("chooses the organization's default model, and the API says the same", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const { configId } = await seedModel(apiClient);
    const second = await apiClient.post("/models", { modelId: SECOND_MODEL, config_id: configId });
    expect(second.status(), await second.text()).toBe(201);
    const before = (await listModels(apiClient)).filter((m) => m.source !== "built-in");
    const current = before.find((m) => m.is_default === true);
    const target = before.find((m) => m.is_default !== true);
    expect(target, "a second model to choose").toBeDefined();

    await page.goto(modelsSettingsPath(browserCtx.org.orgSlug));
    const picker = page.getByRole("group", { name: "Modèle par défaut" }).getByRole("combobox");
    await expect(picker).toBeVisible();
    await picker.click();
    await page.getByRole("option", { name: new RegExp(String(target!.label)) }).click();

    await expect
      .poll(async () => (await listModels(apiClient)).find((m) => m.is_default === true)?.id, {
        timeout: 15_000,
      })
      .toBe(target!.id);
    if (current) {
      const now = await listModels(apiClient);
      expect(now.find((m) => m.id === current.id)?.is_default).toBe(false);
    }
  });

  test("changes who provides the connection, refused while a member holds one", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const configId = await provideModelByMembers(apiClient);
    const own = await apiClient.post("/model-provider-credentials", {
      providerId: "anthropic",
      api_key: "sk-ant-own-e2e",
      config_id: configId,
      owner_type: "user",
    });
    expect(own.status(), await own.text()).toBe(201);
    const ownId = (await own.json()).id as string;

    await page.goto(modelsSettingsPath(browserCtx.org.orgSlug));
    const row = configRow(page, "Anthropic");
    await expect(row.getByText("Chaque membre", { exact: true })).toBeVisible();
    await row.getByRole("button", { name: "Actions de « Anthropic »" }).click();
    await page.getByRole("menuitem", { name: "Changer qui fournit la connexion" }).click();
    const dialog = page.getByRole("dialog", { name: "Qui fournit la connexion de « Anthropic »" });
    await dialog.getByText("L'organisation fournit la connexion", { exact: true }).click();
    await dialog.getByRole("button", { name: SAVE, exact: true }).click();

    // A member still holds a connection: it would serve nothing, so the change waits for its removal.
    await expect(
      dialog.getByText(
        "1 connexion de membre est enregistrée. Retirez-la avant de changer : elle ne servirait plus.",
      ),
    ).toBeVisible();
    expect((await configuration(apiClient, configId)).provided_by).toBe("members");

    const removed = await apiClient.delete(`/model-provider-credentials/${ownId}`);
    expect(removed.status(), await removed.text()).toBeLessThan(300);
    await dialog.getByRole("button", { name: SAVE, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect
      .poll(async () => (await configuration(apiClient, configId)).provided_by, {
        timeout: 15_000,
      })
      .toBe("organization");
    await expect(row.getByText("Chaque membre", { exact: true })).toHaveCount(0);
  });

  test("lets a member connect their own API key from « Moi ici »", async ({
    request,
    browser,
    browserCtx,
    apiClient,
    orgOnlyClient,
  }) => {
    const orgId = browserCtx.org.orgId;
    const configId = await provideModelByMembers(apiClient);

    const member = await registerUser(request);
    const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
      email: member.email,
      role: "member",
      space_assignments: [],
    });
    expect(invited.status()).toBe(201);
    const { token } = await invited.json();
    const accepted = await request.post(`/invite/${token}/accept`, {
      headers: { Cookie: member.cookie, Origin: E2E_BASE_URL },
    });
    expect(accepted.status()).toBe(200);

    const context = await createAuthedContext(browser, member);
    try {
      const page = await context.newPage();
      await page.goto(myModelsPath(browserCtx.org.orgSlug));
      const row = page.locator("[data-row]").filter({ hasText: "Anthropic" });
      await expect(row).toBeVisible();
      // Each member provides the connection: nothing serves this one until they bring theirs.
      await expect(
        row.getByText("Chaque membre fournit sa connexion : connectez la vôtre"),
      ).toBeVisible();

      await rowConnect(row, "Anthropic").click();
      const dialog = page.getByRole("dialog", { name: "Connecter « Anthropic »" });
      // Anthropic takes a key or a Claude Code subscription: the step asks which.
      await pickConnectMode(dialog, KEY_MODE);
      await dialog.getByPlaceholder("sk-...").fill("sk-ant-member-e2e");
      await dialog.getByRole("button", { name: SAVE, exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(row.getByText(/^Ma connexion · /)).toBeVisible();

      // Read back as the member: a personal connection of theirs, in that configuration.
      const memberClient = createOrgOnlyClient(request, member.cookie, orgId);
      const list = await memberClient.get("/model-provider-credentials");
      expect(list.status()).toBe(200);
      const mine = ((await list.json()).data as Array<Record<string, unknown>>).filter(
        (c) => c.owner_type === "user" && c.owner_id === member.userId,
      );
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ config_id: configId, authMode: "api_key" });
    } finally {
      await context.close();
    }
  });
});
