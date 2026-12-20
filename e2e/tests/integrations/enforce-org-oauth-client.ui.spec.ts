// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, configurationRest } from "../../helpers/addresses.ts";

const AUTH = "google";
const WHOLE_ORG = { all_team_spaces: true, space_ids: [] };

test("an organization manager enforces the default OAuth client, then returns the space to it", async ({
  apiClient,
  orgOnlyClient,
  browserCtx,
  authedPage: page,
}) => {
  const { orgSlug } = browserCtx.org;
  const created = await apiClient.post("/packages/integrations", {
    manifest: {
      schema_version: "0.1",
      name: `@${orgSlug}/enforced`,
      display_name: "Enforced",
      version: "0.1.0",
      type: "integration",
      description: "E2E integration with an OAuth client an administrator registers",
      keywords: [],
      icon: "logos:google-icon",
      source: { kind: "none" },
      auths: {
        [AUTH]: {
          type: "oauth2",
          authorization_endpoint: "https://accounts.example.invalid/authorize",
          token_endpoint: "https://accounts.example.invalid/token",
          code_challenge_methods_supported: ["S256"],
          required_scopes: ["openid"],
          authorized_uris: ["https://example.invalid/**"],
          delivery: {
            http: {
              in: "header",
              name: "Authorization",
              prefix: "Bearer ",
              value: "{$credential.access_token}",
            },
          },
        },
      },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();
  const auth = `/integrations/${id}/auths/${AUTH}`;

  const register = async (clientId: string, access?: typeof WHOLE_ORG) => {
    const res = await apiClient.post(`${auth}/oauth-clients`, {
      client_id: clientId,
      client_secret: "secret",
      ...(access ? { access } : {}),
    });
    expect(res.status(), await res.text()).toBe(201);
    return (await res.json()).id as string;
  };
  // The first client reaching every team space becomes the organization default.
  const approved = await register("approved.apps.example.com", WHOLE_ORG);
  const own = await register("own.apps.example.com");
  const chosen = await apiClient.put(`${auth}/default-client`, { client_ref: own });
  expect(chosen.ok(), await chosen.text()).toBe(true);

  await page.goto(
    addressesOf(browserCtx.org).studio(configurationRest("integration", id, "authentication")),
  );
  const spaceField = page.getByTestId(`space-default-client-${AUTH}`);
  await expect(spaceField).toContainText("own.apps.example.com");
  await expect(spaceField).toHaveRole("combobox");

  const enforce = page.getByTestId(`enforce-org-client-${AUTH}`);
  await expect(enforce).toHaveAttribute("aria-checked", "false");
  await enforce.click();
  // What enforcing overrides is said before it applies: the space that chose another client.
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toContainText("Imposer le client par défaut de l'organisation ?");
  await expect(dialog).toContainText("1 espace a choisi un autre client");
  await expect(dialog).toContainText("Aucune connexion n'a été créée par un autre client.");
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === "PUT" &&
      new URL(response.url()).pathname.endsWith("/default-client/enforcement"),
  );
  await dialog.getByRole("button", { name: "Imposer", exact: true }).click();
  expect((await saved).status()).toBe(200);

  await expect(dialog).toBeHidden();
  await expect(enforce).toHaveAttribute("aria-checked", "true");
  // The space's field names the enforced client as text, with the reason.
  await expect(spaceField).toHaveText("approved.apps.example.com");
  await expect(spaceField).not.toHaveRole("combobox");
  await expect(page.getByTestId(`oauth-client-space-default-${AUTH}`)).toContainText(
    "L'organisation impose son client par défaut",
  );

  const list = await (
    await orgOnlyClient.get(`/org-integrations/${id}/auths/${AUTH}/clients`)
  ).json();
  expect(list).toMatchObject({ org_default_ref: approved, default_enforced: true });
  // The space's choice is kept, and said to apply nowhere.
  const pill = page.getByTestId("overrides-pill");
  await expect(pill).toContainText("Choix ignoré dans 1 espace");

  // Releasing asks nothing, and the space's stored choice applies again.
  await enforce.click();
  await expect(enforce).toHaveAttribute("aria-checked", "false");
  await expect(spaceField).toContainText("own.apps.example.com");

  // The organization returns the space to its default, as for its other settings.
  await expect(pill).toContainText("Réécrit dans 1 espace");
  await pill.click();
  const reset = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      new URL(response.url()).pathname.endsWith("/default-client/reset"),
  );
  await page.getByTestId("overrides-popover").getByRole("button").first().click();
  expect((await reset).status()).toBe(200);
  await expect(pill).toBeHidden();
  await expect(spaceField).toContainText("approved.apps.example.com");
});
