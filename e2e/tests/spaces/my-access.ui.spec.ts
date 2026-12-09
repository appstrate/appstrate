// SPDX-License-Identifier: Apache-2.0

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, registerUser } from "../../helpers/seed.ts";
import { Sidebar } from "../../pages/sidebar.ts";

/**
 * « Mon accès »: a member's role is named on the space switcher, explained on its own organization
 * settings page (each space's rights in a modal), and every role refusal names it, with the lowest
 * role allowing the deed and a link to that space's rights.
 * The member is an explicit Exécutant (runner) of the Default space: it launches agents but does
 * not see their content, which the agent page says.
 */
test("a member sees their role on the switcher, on « Mon accès » and in a refusal", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `access-${Date.now().toString(36)}`;
  await createAgent(apiClient, scope, name);

  const member = await registerUser(request);
  const invited = await orgOnlyClient.post(`/orgs/${browserCtx.org.orgId}/members`, {
    email: member.email,
    role: "member",
    space_assignments: [{ spaceId, preset_role: "runner" }],
  });
  expect(invited.status()).toBe(201);
  const { token } = await invited.json();
  const accepted = await request.post(`/invite/${token}/accept`, {
    headers: { Cookie: member.cookie, Origin: "http://localhost:3000" },
  });
  expect(accepted.status()).toBe(200);

  const context = await createAuthedContext(browser, member, browserCtx.org.orgId, spaceId);
  const page = await context.newPage();
  try {
    const sidebar = new Sidebar(page);

    // 1. The switcher's trigger names the role after the space.
    await page.goto("/dashboard");
    await expect(sidebar.switcherButton).toContainText("Default · Exécutant");

    // 2. « Mon accès », from the switcher: an organization settings page, every space's role.
    await sidebar.openSwitcher();
    await sidebar.dropdownMenu.getByRole("link", { name: "Mon accès" }).click();
    await expect(page).toHaveURL(/\/org-settings\/my-access$/);
    const access = page.getByRole("dialog");
    await expect(access.getByText("Vos rôles dans les espaces")).toBeVisible();
    await expect(access.getByText("Ici", { exact: true })).toHaveCount(0);
    await expect(access.getByText("Exécutant").first()).toBeVisible();
    await expect(access.getByText(/Lance ce qui est construit/)).toBeVisible();

    // A space's row opens its rights in a modal over the settings, addressed by `?space=`.
    await access.getByRole("button", { name: "Voir vos droits dans Default" }).click();
    const rights = page.getByRole("dialog", { name: "Vos droits dans Default" });
    await expect(rights).toBeVisible();
    await expect(page).toHaveURL(/\/org-settings\/my-access\?space=/);
    await expect(
      rights.getByText("Pour obtenir davantage, demandez à un administrateur de l'espace."),
    ).toBeVisible();
    await rights.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(rights).toHaveCount(0);
    await expect(page).toHaveURL(/\/org-settings\/my-access$/);

    // 3. The agent page's refusal names the role and the one that allows it.
    await page.goto(`/agents/${scope}/${name}`);
    await page.getByRole("tab", { name: /Vue d.ensemble/ }).click();
    const notice = page.getByRole("note").filter({ hasText: "Votre rôle (Exécutant)" });
    await expect(notice).toContainText(/il faut le rôle \S+/);
    await expect(notice).toContainText("Demandez-le à un administrateur de l'espace.");
    await notice.getByRole("link", { name: "Voir mon accès" }).click();
    await expect(page).toHaveURL(/\/org-settings\/my-access\?space=/);
    await expect(page.getByRole("dialog", { name: "Vos droits dans Default" })).toBeVisible();
  } finally {
    await context.close();
  }
});
