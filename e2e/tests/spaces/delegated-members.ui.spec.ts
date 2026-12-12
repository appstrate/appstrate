// SPDX-License-Identifier: Apache-2.0

import type { APIRequestContext, Page } from "@playwright/test";
import type { SpaceRolePreset } from "@appstrate/core/permissions";
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, registerUser, type AuthResult } from "../../helpers/seed.ts";
import { createApiClient, createOrgOnlyClient } from "../../helpers/api-client.ts";
import { openRowMenuItem } from "../../helpers/table.ts";
import { seedModel } from "../../helpers/models.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";
import { addressesOf, packageRest, packageListRest, runRest } from "../../helpers/addresses.ts";

/**
 * Space settings › Members: « Ajouter un membre » is the page's button, and
 * opens its modal over the page.
 */
async function openAddMember(page: Page) {
  await page.getByTestId("add-space-member-button").click();
  const dialog = page.getByRole("dialog", {
    name: /Ajouter un membre à l.espace|Add a member to the space/,
  });
  await expect(dialog).toBeVisible();
  return dialog;
}

test("Guest space admins assign preset roles by email without an organization directory", async ({
  request,
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  const guest = await registerUser(request);
  const target = await registerUser(request);
  async function join(user: AuthResult, role: "guest" | "member") {
    const invited = await orgOnlyClient.post(`/orgs/${browserCtx.org.orgId}/members`, {
      email: user.email,
      role,
      space_assignments: role === "guest" ? [{ spaceId, preset_role: "admin" }] : [],
    });
    expect(invited.status()).toBe(201);
    const { token } = await invited.json();
    const accepted = await request.post(`/invite/${token}/accept`, {
      headers: { Cookie: user.cookie, Origin: E2E_BASE_URL },
    });
    expect(accepted.status()).toBe(200);
  }
  await join(guest, "guest");
  await join(target, "member");
  const context = await createAuthedContext(browser, guest);
  const page = await context.newPage();
  try {
    await page.goto(addressesOf(browserCtx.org).spaceSettings("members", spaceId));
    const dialog = await openAddMember(page);
    await expect(dialog.locator("#space-member-user")).toHaveCount(0);
    await expect(dialog.locator("#space-member-external")).toHaveCount(0);
    const email = dialog.locator("#space-member-email");
    await email.fill("not-an-email");
    await email.press("Enter");
    await expect(email).toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("alert")).toBeVisible();
    await email.fill(target.email.toUpperCase());
    await dialog.locator("#space-member-role").click();
    await expect(
      page.getByRole("option", { name: /^(Administrateur de l'espace|Space admin)$/ }),
    ).toBeVisible();
    await page.getByRole("option", { name: /^(Lecteur|Viewer)$/ }).click();
    const added = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/api/spaces/${spaceId}/members`),
    );
    await email.press("Enter");
    expect((await added).status()).toBe(201);
    await expect(
      page.getByRole("row").filter({ hasText: target.email }).getByRole("combobox"),
    ).toContainText(/Lecteur|Viewer/);
  } finally {
    await context.close();
  }
});

test("resetting an explicit viewer explains and confirms the default operator access", async ({
  request,
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const target = await registerUser(request);
  const spaceId = browserCtx.org.defaultSpaceId;
  const invited = await orgOnlyClient.post(`/orgs/${browserCtx.org.orgId}/members`, {
    email: target.email,
    role: "member",
    space_assignments: [{ spaceId, preset_role: "viewer" }],
  });
  expect(invited.status()).toBe(201);
  const { token } = await invited.json();
  expect(
    (
      await request.post(`/invite/${token}/accept`, {
        headers: { Cookie: target.cookie, Origin: E2E_BASE_URL },
      })
    ).status(),
  ).toBe(200);
  await page.goto(addressesOf(browserCtx.org).spaceSettings("members"));
  const row = page.getByRole("row").filter({ hasText: target.email });
  await expect(row.getByRole("combobox")).toContainText(/Lecteur|Viewer/);
  // The row's « … » menu holds the deed; it opens its own confirmation.
  await openRowMenuItem(page, target.email, "Rétablir le rôle par défaut");
  const dialog = page.getByRole("alertdialog", {
    name: /Rétablir le rôle par défaut|Restore default role/i,
  });
  await expect(dialog).toContainText(/Opérateur|Operator/);
  await expect(dialog).toContainText(/davantage de permissions|more permissions/i);
  const before = await orgOnlyClient.get(`/spaces/${spaceId}/members`);
  expect(
    (await before.json()).data.find(
      (member: { userId: string }) => member.userId === target.userId,
    ),
  ).toMatchObject({ source: "explicit", role: { preset_role: "viewer" } });
  await dialog
    .getByRole("button", { name: /Rétablir le rôle par défaut|Restore default role/i })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(row.getByRole("combobox")).toContainText(/Opérateur|Operator/);
  const after = await orgOnlyClient.get(`/spaces/${spaceId}/members`);
  expect(
    (await after.json()).data.find((member: { userId: string }) => member.userId === target.userId),
  ).toMatchObject({ source: "open_space", role: { preset_role: "operator" } });
});

test("space settings retain edits and expose a forbidden save response", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const path = `/api/spaces/${browserCtx.org.defaultSpaceId}`;
  await page.route(`**${path}`, (route) =>
    route.request().method() === "PATCH"
      ? route.fulfill({
          status: 403,
          contentType: "application/problem+json",
          body: JSON.stringify({
            title: "Forbidden",
            detail: "Space update denied for this role",
            status: 403,
          }),
        })
      : route.continue(),
  );
  await page.goto(addressesOf(browserCtx.org).spaceSettings("general"));
  // A refused manual save retains the typed name.
  const name = page.getByRole("textbox", { name: "Nom", exact: true });
  await name.fill("Unpersisted name");
  const refused = page.waitForResponse(
    (response) => response.request().method() === "PATCH" && response.status() === 403,
  );
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  await refused;
  // The refusal is toasted, and what was typed stays typed.
  await expect(
    page.locator("[data-sonner-toast]").filter({ hasText: "Space update denied for this role" }),
  ).toBeVisible();
  await expect(name).toHaveValue("Unpersisted name");
  const persisted = await orgOnlyClient.get(`/spaces/${browserCtx.org.defaultSpaceId}`);
  expect((await persisted.json()).name).not.toBe("Unpersisted name");
});

test("organization administrators invite an external guest directly into the selected space", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(at.spaceSettings("members"));
  const dialog = await openAddMember(page);
  await dialog.locator("#space-member-external").click();
  const address = `space-guest-${Date.now()}@test.com`;
  await dialog.locator("#space-member-email").fill(address);
  await dialog.locator("#space-member-role").click();
  await page.getByRole("option", { name: /^(Lecteur|Viewer)$/ }).click();
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/api/orgs/${browserCtx.org.orgId}/members`),
  );
  await dialog.locator("#space-member-email").press("Enter");
  const response = await submitted;
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({
    email: address,
    role: "guest",
    space_assignments: [{ spaceId: browserCtx.org.defaultSpaceId, preset_role: "viewer" }],
  });
  await expect(dialog.getByRole("button", { name: /Copier le lien|Copy link/i })).toBeVisible();
  const manage = dialog.getByRole("link", {
    name: /Gérer les invitations|Manage pending invitations/i,
  });
  await expect(manage).toHaveAttribute("href", at.settings("members"));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  const persisted = await orgOnlyClient.get(`/orgs/${browserCtx.org.orgId}`);
  expect(
    (await persisted.json()).invitations.find((item: { email: string }) => item.email === address),
  ).toMatchObject({
    role: "guest",
    space_assignments: [{ spaceId: browserCtx.org.defaultSpaceId, preset_role: "viewer" }],
  });
  await page.keyboard.press("Escape");
  await openAddMember(page);
  await expect(dialog.locator("#space-member-existing")).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByRole("button", { name: /Copier le lien|Copy link/i })).toHaveCount(0);
  await dialog.locator("#space-member-external").click();
  await expect(dialog.locator("#space-member-email")).toHaveValue("");
});

test("a pending guest invitation shows in the space and a second invite for the address is refused", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const address = `pending-guest-${Date.now()}@test.com`;
  const created = await orgOnlyClient.post(`/orgs/${browserCtx.org.orgId}/members`, {
    email: address,
    role: "guest",
    space_assignments: [{ spaceId: browserCtx.org.defaultSpaceId, preset_role: "viewer" }],
  });
  expect(created.status()).toBe(201);
  const invitation = await created.json();
  const at = addressesOf(browserCtx.org);
  await page.goto(at.spaceSettings("members"));
  // The invitation sits in the « Invitations » table, with the role it
  // gives here, and is not a row of the members table: it is not a member yet.
  const pendingRow = page
    .getByRole("table", { name: /^Invitations$/ })
    .getByRole("row")
    .filter({ hasText: address });
  await expect(pendingRow).toBeVisible();
  await expect(pendingRow).toContainText(/Lecteur|Viewer/);
  await expect(
    page
      .getByRole("table", { name: /^(Membres|Members)$/ })
      .getByRole("row")
      .filter({ hasText: address }),
  ).toHaveCount(0);

  const dialog = await openAddMember(page);
  await dialog.locator("#space-member-external").click();
  await dialog.locator("#space-member-email").fill(address.toUpperCase());
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith(`/api/orgs/${browserCtx.org.orgId}/members`),
  );
  await dialog.locator("#space-member-email").press("Enter");
  const response = await submitted;
  expect(response.status()).toBe(409);
  expect(await response.json()).toMatchObject({
    code: "invitation_already_pending",
    invitation_id: invitation.id,
  });
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText(/déjà en attente|already pending/i);
  await expect(
    alert.getByRole("link", { name: /Gérer les invitations|Manage pending invitations/i }),
  ).toHaveAttribute("href", at.settings("members"));
  await expect(dialog.getByRole("button", { name: /Copier le lien|Copy link/i })).toHaveCount(0);

  const persisted = await orgOnlyClient.get(`/orgs/${browserCtx.org.orgId}`);
  const pending = (await persisted.json()).invitations.filter(
    (item: { email: string }) => item.email === address,
  );
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ id: invitation.id, token: invitation.token });
});

/**
 * Invite `user` into `org` and have them accept, so the member exists with the
 * space role the caller names. Every delegated-member test above open-codes
 * this pair of calls; the two below need it with a preset and a run to follow.
 */
async function joinSpace(
  request: APIRequestContext,
  orgOnlyClient: ReturnType<typeof createOrgOnlyClient>,
  orgId: string,
  user: AuthResult,
  spaceAssignments: Array<{ spaceId: string; preset_role: SpaceRolePreset }>,
): Promise<void> {
  const invited = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: user.email,
    role: "member",
    space_assignments: spaceAssignments,
  });
  expect(invited.status()).toBe(201);
  const { token } = await invited.json();
  const accepted = await request.post(`/invite/${token}/accept`, {
    headers: { Cookie: user.cookie, Origin: E2E_BASE_URL },
  });
  expect(accepted.status()).toBe(200);
}

test("a runner lands on the agents page, can run, and cannot read what it runs", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const agentName = `runner-preset-${Date.now()}`;
  await createAgent(apiClient, scope, agentName);

  const runner = await registerUser(request);
  await joinSpace(request, orgOnlyClient, browserCtx.org.orgId, runner, [
    { spaceId, preset_role: "runner" },
  ]);

  const at = addressesOf(browserCtx.org);
  const context = await createAuthedContext(browser, runner);
  const page = await context.newPage();
  try {
    // The sidebar asks for the permission each landing page needs: `agents:run`
    // opens Agents, and `skills:read` — which the preset withholds — hides Skills.
    await page.goto(at.studio(packageListRest("agent")));
    const navLink = (href: string) => page.locator(`a[data-sidebar="menu-button"][href="${href}"]`);
    await expect(navLink(at.studio(packageListRest("agent")))).toBeVisible();
    await expect(navLink(at.studio(packageListRest("skill")))).toHaveCount(0);
    await expect(navLink(at.studio("schedules"))).toHaveCount(0);
    await expect(page.getByText(`Test Agent ${agentName}`).first()).toBeVisible();

    // The detail is the SUMMARY read: it launches and opens on the runner's own
    // runs, where a full reader opens on the overview. The overview says the role does not
    // open what the agent is made of, where a full reader sees its definition. The package's sheet
    // asks for `spaces:read`, which the preset withholds: the page draws no link to it (no « Voir le
    // package », and the id is text, not the « Voir dans le catalogue : <id> » chip).
    const detailPath = at.studio(packageRest("agent", `${scope}/${agentName}`));
    await page.goto(detailPath);
    await expect(page.getByRole("button", { name: /^(Lancer|Run)$/ }).first()).toBeVisible();
    await expect(page.getByRole("tab", { name: "Runs", exact: true })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await page.getByRole("tab", { name: "Aperçu", exact: true }).click();
    await expect(
      page.getByRole("note").filter({
        hasText: /pas de voir son contenu|not see what it is made of/,
      }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Voir le package" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: /^Voir dans le catalogue/ })).toHaveCount(0);
    // The id stays readable, as text outside any link.
    const idText = { hasText: `${scope}/${agentName}` };
    await expect(page.getByRole("main").locator("code", idText)).toBeVisible();
    await expect(page.getByRole("main").locator("a code", idText)).toHaveCount(0);
    expect(
      await page
        .locator("a[href]")
        .evaluateAll(
          (links, sheet) => links.filter((a) => a.getAttribute("href")?.startsWith(sheet)).length,
          at.packageSheet(`${scope}/${agentName}`),
        ),
    ).toBe(0);
    // Typed, the sheet's address answers not-found to this role, whatever the tab.
    for (const tab of ["files", "versions"] as const) {
      await page.goto(at.packageSheet(`${scope}/${agentName}`, tab));
      await expect(page.getByText("Cette page n'existe pas ici.")).toBeVisible();
    }

    // A typed URL for a surface the preset withholds is the shared refusal
    // panel, not a page firing a column of 403s.
    await page.goto(at.studio(packageListRest("skill")));
    await expect(page.getByText(/n'avez pas accès|do not have access/i)).toBeVisible();
  } finally {
    await context.close();
  }
});

test("an operator's runs page and run detail hold only its own runs", async ({
  request,
  browser,
  browserCtx,
  apiClient,
  orgOnlyClient,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  const scope = `@${browserCtx.org.orgSlug}`;
  const tag = Date.now();
  const agentA = `runs-mine-a-${tag}`;
  const agentB = `runs-mine-b-${tag}`;
  await createAgent(apiClient, scope, agentA);
  await createAgent(apiClient, scope, agentB);

  // Two colleagues in the same space, each an `operator`: `runs:read` is the
  // runs they launched, and `runs:read-all` is what neither holds.
  const [alice, bob] = [await registerUser(request), await registerUser(request)];
  for (const member of [alice, bob]) {
    await joinSpace(request, orgOnlyClient, browserCtx.org.orgId, member, [
      { spaceId, preset_role: "operator" },
    ]);
  }
  // A launch resolves a model before it creates the run row, so the org needs
  // one. Nothing here reaches the provider: the run fails in the background,
  // and a failed run is still a run these two must not read across.
  await seedModel(apiClient);

  // No `?version=` selector: an operator holds `agents:run` and no
  // `agents:write`, so the draft is not theirs to launch (`403
  // draft_not_writable`). An omitted selector runs the version
  // `POST /packages/agents` published at creation — which is what these two
  // launch, and all this test needs is that each run exists and is theirs.
  async function launch(member: AuthResult, agent: string): Promise<string> {
    const res = await createApiClient(request, {
      cookie: member.cookie,
      orgId: browserCtx.org.orgId,
      spaceId,
    }).post(`/agents/${scope}/${agent}/run`, {});
    expect(res.status()).toBe(201);
    return (await res.json()).id;
  }
  const aliceRun = await launch(alice, agentA);
  const bobRun = await launch(bob, agentB);

  const at = addressesOf(browserCtx.org);
  const context = await createAuthedContext(browser, alice);
  const page = await context.newPage();
  try {
    await page.goto(at.studio("runs"));
    // A row links its run twice: a cover over the whole row (aria-hidden) and the
    // run's own name. The name is the one a reader follows.
    const runLink = (id: string) => page.locator(`a[href$="/runs/${id}"]:not([aria-hidden])`);
    await expect(runLink(aliceRun)).toBeVisible();
    await expect(runLink(bobRun)).toHaveCount(0);
    // Not a 403: a run the caller may not read is indistinguishable from one
    // that does not exist, so the detail page stays on its URL and renders the
    // "not found or not accessible" panel — no redirect, none of the run.
    const bobRunPath = at.studio(runRest(`${scope}/${agentB}`, bobRun));
    await page.goto(bobRunPath);
    await expect(
      page.getByText(/Élément introuvable ou inaccessible|Not found, or not accessible/),
    ).toBeVisible();
    await expect(page).toHaveURL(bobRunPath);
    // The shell's own Studio / Chat tabs stay; the page itself offers none.
    await expect(page.getByRole("main").getByRole("tab")).toHaveCount(0);
  } finally {
    await context.close();
  }
});
