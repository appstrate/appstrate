// SPDX-License-Identifier: Apache-2.0

/**
 * The settings of the models that are one control each, written at once, then read back through
 * the API: the organization's default model (Settings › Models, « Modèle par défaut »), who
 * provides a configuration's connection (refused while the side being left holds one), and a
 * member connecting a personal API key from Preferences › Models.
 *
 * Nothing here talks to a model provider: the keys are rows, never used.
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { MODELS_SETTINGS_PATH, SAVE, configRow, listModels } from "../../helpers/models.ts";
import { createOrgOnlyClient, type ApiClient } from "../../helpers/api-client.ts";
import { registerUser } from "../../helpers/seed.ts";

/** Two ids the catalog carries for Anthropic (neither is described by the spec). */
const FIRST_MODEL = "claude-sonnet-4-5-20250929";
const SECOND_MODEL = "claude-opus-4-7";

/** Anthropic's configuration, an organization key under it, and two of its models. */
async function seedAnthropic(
  apiClient: Pick<ApiClient, "post" | "get">,
): Promise<{ configId: string }> {
  const key = await apiClient.post("/model-provider-credentials", {
    providerId: "anthropic",
    api_key: "sk-ant-e2e",
  });
  expect(key.status(), await key.text()).toBe(201);
  const configId = (await key.json()).config_id as string;
  for (const modelId of [FIRST_MODEL, SECOND_MODEL]) {
    const model = await apiClient.post("/models", { modelId, config_id: configId });
    expect(model.status(), await model.text()).toBe(201);
  }
  return { configId };
}

/** Anthropic's configuration, each member providing the connection, with no connection yet. */
async function seedAnthropicByMembers(apiClient: Pick<ApiClient, "post">): Promise<string> {
  const created = await apiClient.post("/model-configs", {
    provider_id: "anthropic",
    provided_by: "members",
  });
  expect(created.status(), await created.text()).toBe(201);
  return (await created.json()).id as string;
}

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
  }) => {
    await seedAnthropic(apiClient);
    const before = (await listModels(apiClient)).filter((m) => m.source !== "built-in");
    const current = before.find((m) => m.is_default === true);
    const target = before.find((m) => m.is_default !== true);
    expect(target, "a second model to choose").toBeDefined();

    await page.goto(MODELS_SETTINGS_PATH);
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
  }) => {
    const configId = await seedAnthropicByMembers(apiClient);
    const own = await apiClient.post("/model-provider-credentials", {
      providerId: "anthropic",
      api_key: "sk-ant-own-e2e",
      config_id: configId,
      owner_type: "user",
    });
    expect(own.status(), await own.text()).toBe(201);
    const ownId = (await own.json()).id as string;

    await page.goto(MODELS_SETTINGS_PATH);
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

  test("lets a member connect their own API key from Preferences", async ({
    request,
    browser,
    browserCtx,
    apiClient,
    orgOnlyClient,
  }) => {
    const orgId = browserCtx.org.orgId;
    const configId = await seedAnthropicByMembers(apiClient);

    const member = await registerUser(request);
    const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
      email: member.email,
      role: "member",
      space_assignments: [],
    });
    expect(invited.status()).toBe(201);
    const { token } = await invited.json();
    const accepted = await request.post(`/invite/${token}/accept`, {
      headers: { Cookie: member.cookie, Origin: "http://localhost:3000" },
    });
    expect(accepted.status()).toBe(200);

    const context = await createAuthedContext(
      browser,
      member,
      orgId,
      browserCtx.org.defaultSpaceId,
    );
    try {
      const page = await context.newPage();
      await page.goto("/preferences/models");
      const row = page.locator("[data-row]").filter({ hasText: "Anthropic" });
      await expect(row).toBeVisible();
      // Each member provides the connection: nothing serves this one until they bring theirs.
      await expect(
        row.getByText("Chaque membre fournit sa connexion : connectez la vôtre"),
      ).toBeVisible();

      await row.getByRole("button", { name: "Connecter", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Connecter « Anthropic »" });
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
