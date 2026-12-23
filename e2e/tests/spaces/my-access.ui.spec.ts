// SPDX-License-Identifier: Apache-2.0

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, registerUser } from "../../helpers/seed.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";
import { addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";

/**
 * « Mon accès »: a member's role is named on the space switcher, explained on its « Moi ici » page
 * of the organization (each space's rights in a modal), and every role refusal names it, with the lowest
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
    headers: { Cookie: member.cookie, Origin: E2E_BASE_URL },
  });
  expect(accepted.status()).toBe(200);

  const at = addressesOf(browserCtx.org);
  const myAccess = at.me("access");
  const context = await createAuthedContext(browser, member);
  const page = await context.newPage();
  /** Whether the address carries a space's rights modal (`?spaceRights=`). */
  const showsRights = () => new URL(page.url()).searchParams.has("spaceRights");
  try {
    const sidebar = new Sidebar(page);

    // 1. The switcher's trigger names the role after the space.
    await page.goto(at.studio("dashboard", spaceId));
    await expect(sidebar.switcherButton).toContainText("Default · Exécutant");

    // 2. « Mon accès », from the profile's menu: a full page of the Organization shell, under the
    // rail's « Moi ici », every space's role.
    await sidebar.followProfileEntry("Mon accès");
    await expect(page).toHaveURL(myAccess);
    await expect(
      page
        .getByRole("navigation", { name: "Moi ici", exact: true })
        .getByRole("link", { name: "Mon accès", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    const access = page.getByRole("main");
    await expect(access.getByText("Vos rôles dans les espaces")).toBeVisible();
    await expect(access.getByText("Exécutant").first()).toBeVisible();
    await expect(access.getByText(/Lance ce qui est construit/)).toBeVisible();

    // A space's row opens its rights in a modal over the settings, addressed by `?spaceRights=`.
    await access.getByRole("button", { name: "Voir vos droits dans Default" }).click();
    const rights = page.getByRole("dialog", { name: "Vos droits dans Default" });
    await expect(rights).toBeVisible();
    await expect(page).toHaveURL(atPath(myAccess));
    await expect.poll(showsRights).toBe(true);
    await expect(
      rights.getByText("Pour obtenir davantage, demandez à un administrateur de l'espace."),
    ).toBeVisible();
    await rights.getByRole("button", { name: "Fermer", exact: true }).click();
    await expect(rights).toHaveCount(0);
    await expect(page).toHaveURL(myAccess);

    // 3. The agent page's refusal names the role and the one that allows it.
    await page.goto(at.studio(packageRest("agent", `${scope}/${name}`), spaceId));
    await page.getByRole("tab", { name: "Aperçu", exact: true }).click();
    const notice = page.getByRole("note").filter({ hasText: "Votre rôle (Exécutant)" });
    await expect(notice).toContainText("il faut le rôle Opérateur");
    await expect(notice).toContainText("Demandez-le à un administrateur de l'espace.");
    await notice.getByRole("link", { name: "Voir mon accès" }).click();
    await expect(page).toHaveURL(atPath(myAccess));
    await expect.poll(showsRights).toBe(true);
    await expect(page.getByRole("dialog", { name: "Vos droits dans Default" })).toBeVisible();
  } finally {
    await context.close();
  }
});
