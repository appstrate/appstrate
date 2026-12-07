// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createIntegration } from "../../helpers/seed.ts";

test("an owner shares a connection with every team space from the connection picker, after confirming", async ({
  apiClient,
  browserCtx,
  authedPage: page,
}) => {
  const { id } = await createIntegration(apiClient, `@${browserCtx.org.orgSlug}`, "all-teams");
  const connected = await apiClient.post(`/integrations/${id}/auths/api/connect/fields`, {
    credentials: { api_key: "test-account" },
  });
  const { id: connectionId } = await connected.json();
  const editor = page.getByTestId(`share-editor-${connectionId}`);

  await page.goto("/preferences/connections");
  await page.getByRole("heading", { name: "Test Integration all-teams" }).click();
  await editor.click();
  const shared = page.waitForResponse(
    (r) =>
      r.request().method() === "PUT" &&
      new URL(r.url()).pathname === `/api/me/connections/${connectionId}/access`,
  );
  await page.getByTestId(`share-target-${connectionId}-all`).click();
  // Opening to every team space is asked once before it is written.
  await page.getByRole("button", { name: "Ouvrir à tous", exact: true }).click();
  const response = await shared;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ all_team_spaces: true, space_ids: [] });
  await expect(editor).toHaveText("Tous les espaces d'équipe");
});
