// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createIntegration } from "../../helpers/seed.ts";

test("an owner shares a connection with every team space from their connections page, then saves", async ({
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
  // The popover edits a draft: nothing is written until « Enregistrer ».
  await page.getByTestId(`share-save-${connectionId}`).click();
  const response = await shared;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ all_team_spaces: true, space_ids: [] });
  // The default space is open: every member of the organization, present and future, reaches it.
  await expect(editor).toHaveText("Toute l'organisation");
});
