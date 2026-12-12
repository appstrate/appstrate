// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { accountPath } from "../../helpers/addresses.ts";
import { chooseReachMode } from "../../helpers/reach.ts";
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

  // « Mes connexions » is the account's, across its organizations.
  await page.goto(accountPath("connections"));
  await page.getByRole("heading", { name: "Test Integration all-teams" }).click();
  await editor.click();
  const shared = page.waitForResponse(
    (r) =>
      r.request().method() === "PUT" &&
      new URL(r.url()).pathname === `/api/me/connections/${connectionId}/access`,
  );
  await chooseReachMode(page, `share-target-${connectionId}`, "all");
  // The dialog edits a draft: nothing is written until « Enregistrer ».
  await page.getByTestId(`share-save-${connectionId}`).click();
  const response = await shared;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toEqual({ all_team_spaces: true, space_ids: [] });
  // The team axis is said in words alone, without faces.
  await expect(editor).toHaveText("Toute l'organisation");
});
