// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createIntegration } from "../../helpers/seed.ts";

test("an owner shares a connection with every team space from the connection picker", async ({
  apiClient,
  browserCtx,
  authedPage: page,
}) => {
  const { orgSlug } = browserCtx.org;
  const { id } = await createIntegration(apiClient, `@${orgSlug}`, "all-teams");
  const connected = await apiClient.post(`/integrations/${id}/auths/api/connect/fields`, {
    credentials: { api_key: "test-account" },
  });
  expect(connected.ok(), await connected.text()).toBe(true);
  const connection = await connected.json();

  await page.goto("/preferences/connections");
  await page.getByRole("heading", { name: "Test Integration all-teams" }).click();
  await page.getByTestId(`share-editor-${connection.id}`).click();
  const shared = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname ===
        `/api/integrations/${id}/connections/${connection.id}/shares`,
  );
  await page.getByTestId(`share-target-${connection.id}-all`).click();
  const response = await shared;
  expect(response.status()).toBe(204);
  expect(response.request().postDataJSON()).toEqual({ all_team_spaces: true });
  await expect(page.getByTestId(`share-editor-${connection.id}`)).toHaveText(
    "Tous les espaces d'équipe",
  );
});
