// SPDX-License-Identifier: Apache-2.0

/**
 * "View as role" in the browser.
 *
 * Two halves. The first three tests take the REAL path — the dialog, from each
 * of its two triggers — because that is the only place the portalled
 * `<Select>`s and radio options can be exercised at all (the no-DOM web harness
 * renders the whole dialog as an empty string). The rest seed the persisted
 * persona directly, which is how a RELOAD and a persona whose space or stream
 * the server refuses can be reached without re-driving the dialog each time.
 *
 * The Run button is the discriminator throughout: it is gated on `agents:run`,
 * which a `viewer` in the space does not hold and the previewing owner does.
 */

import {
  test,
  expect,
  createAuthedContext,
  seedRolePreview,
  PREVIEW_STORAGE_KEY,
} from "../../fixtures/browser.fixture.ts";
import type { Page } from "@playwright/test";
import { accountPath, addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";
import { createAgent, createSpace } from "../../helpers/seed.ts";
import { Sidebar } from "../../pages/sidebar.ts";

/**
 * The preview is a deed of the page's Actions menu (Roles, Space members): open
 * the menu, take the entry by its test id, and answer the modal it opens over
 * the settings page.
 */
async function openViewAs(page: Page, entry: "view-as-button" | "view-as-space-button") {
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByTestId(entry).click();
  const dialog = page.getByRole("dialog", { name: /Prévisualiser un rôle|Preview a role/ });
  await expect(dialog).toBeVisible();
  return dialog;
}

const banner = (page: Page) => page.getByTestId("view-as-banner");
/** The detail header renders a wide and a compact variant of the same action. */
const runButton = (page: Page) => page.getByRole("button", { name: /^(Lancer|Run)$/ });

test.describe("View as role", () => {
  test("is entered from the Roles page and left from the banner @critical", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const agentName = `view-as-entry-${Date.now()}`;
    await createAgent(apiClient, scope, agentName);
    const at = addressesOf(browserCtx.org);
    const agentUrl = at.studio(packageRest("agent", `${scope}/${agentName}`));

    // Start in ANOTHER open space: entering a space-scoped preview has to land
    // where the persona's role applies, not leave the user where they were.
    const elsewhere = await createSpace(apiClient, `elsewhere-${Date.now()}`);
    // (The organization's settings are a page of their own with no space in their
    // address: the switch is made in the Studio before reaching them by the app's
    // own links, so the dialog's space default is the one last worked in.)
    await page.goto(at.studio("agents"));
    await new Sidebar(page).switchSpace(elsewhere.name);
    await page.getByRole("link", { name: "Paramètres de l'organisation", exact: true }).click();
    await page.getByRole("link", { name: "Rôles", exact: true }).click();

    const dialog = await openViewAs(page, "view-as-button");
    // Only the two roles a preview can be: previewing owner/admin would remove
    // nothing, and the server refuses it.
    await expect(dialog.getByRole("radio", { name: /^(Membre|Member)\b/ })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: /^Invité/ })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: /Administrateur/ })).toHaveCount(0);
    // Space defaults to the one the user is in; the role is chosen here.
    await expect(dialog.locator("#view-as-space")).toContainText(elsewhere.name);
    await dialog.locator("#view-as-space").click();
    await page.getByRole("option", { name: "Default", exact: true }).click();
    await dialog.locator("#view-as-space-role").click();
    await page.getByRole("option", { name: /^(Lecteur|Viewer)$/ }).click();
    await expect(dialog.locator("#view-as-space-role")).toContainText("Lecteur");

    await dialog.getByTestId("view-as-submit").click();

    // A space persona lands on that space's Studio, where the banner is drawn.
    await expect(page).toHaveURL(atPath(at.studio("dashboard")));
    await expect(banner(page)).toBeVisible();
    await expect(banner(page)).toContainText("Lecteur");
    await expect(banner(page)).not.toContainText(
      /tout membre de l'organisation|every organization member/,
    );

    await page.goto(agentUrl);
    await expect(runButton(page)).toHaveCount(0);

    // Elsewhere the persona is an implicit member of an open space with its
    // default role, and the banner says so for the space being looked at.
    await new Sidebar(page).switchSpace(elsewhere.name);
    await expect(banner(page)).toContainText(elsewhere.name);
    await expect(banner(page)).toContainText(/Opérateur|Operator/);
    await expect(banner(page)).toContainText(
      /tout membre de l'organisation|every organization member/,
    );

    await banner(page)
      .getByRole("button", { name: /^(Quitter|Exit)$/ })
      .click();
    await expect(banner(page)).toHaveCount(0);
    await page.goto(agentUrl);
    await expect(runButton(page).first()).toBeVisible();
  });

  test("waits for the role catalog instead of calling it empty", async ({
    authedPage: page,
    browserCtx,
  }) => {
    // The catalog is what says which roles are grantable HERE; treating "not
    // answered yet" as "none" told every cold open that no role was previewable.
    let release = () => {};
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/spaces/*/roles*", async (route) => {
      await stalled;
      await route.continue();
    });

    await page.goto(addressesOf(browserCtx.org).spaceSettings("members"));
    const dialog = await openViewAs(page, "view-as-space-button");

    await expect(dialog.getByRole("status")).toBeVisible();
    await expect(dialog).not.toContainText("Aucun rôle prévisualisable");
    await expect(dialog.getByTestId("view-as-submit")).toBeDisabled();

    release();
    await expect(dialog.locator("#view-as-space-role")).toBeVisible();
    await expect(dialog.getByRole("status")).toHaveCount(0);
  });

  test("is entered from Space members, as a guest with no space", async ({
    authedPage: page,
    browserCtx,
  }) => {
    await page.goto(addressesOf(browserCtx.org).spaceSettings("members"));
    const dialog = await openViewAs(page, "view-as-space-button");
    await dialog.getByRole("radio", { name: /^Invité/ }).click();
    // A guest belongs to no space unless assigned; drop the space half so the
    // persona is the org role alone.
    await dialog.locator("#view-as-space").click();
    await page.getByRole("option", { name: "Aucun espace" }).click();
    // The SPA's OWN next read of the spaces list, not a hand-built request: what
    // is under test is that the persona rides the app's transport, is answered
    // as the persona (the marker), and empties the list a guest with no
    // assignment sees. Captured through `route` rather than `waitForResponse`
    // because dropping every space navigates the app away, and a response body
    // cannot be read after that.
    let previewed: { header?: string; marker?: string; status: number; body: string } | undefined;
    await page.route(
      (url) => url.pathname === "/api/spaces",
      async (route) => {
        const response = await route.fetch();
        const header = route.request().headers()["x-view-as"];
        if (!previewed && header) {
          previewed = {
            header,
            marker: response.headers()["x-view-as-active"],
            status: response.status(),
            body: await response.text(),
          };
        }
        await route.fulfill({ response });
      },
    );
    await dialog.getByTestId("view-as-submit").click();

    await expect.poll(() => previewed?.header).toBe("org_role=guest");
    // Captured: later reads go to the network as they are. Leaving the preview re-reads the
    // spaces, and a read still routed when the test ends fails in `route.fetch`.
    await page.unrouteAll({ behavior: "ignoreErrors" });
    expect(previewed?.status).toBe(200);
    expect(previewed?.marker).toBe("1");
    expect((JSON.parse(previewed?.body ?? "{}") as { data: unknown[] }).data).toEqual([]);

    await expect(banner(page)).toBeVisible();
    await expect(banner(page)).toContainText("Invité");

    await banner(page)
      .getByRole("button", { name: /^(Quitter|Exit)$/ })
      .click();
    await expect(banner(page)).toHaveCount(0);
  });

  test("does not start a preview the user cancelled while it was loading", async ({
    authedPage: page,
    browserCtx,
  }) => {
    // Submitting loads the persona's org row before committing anything, and
    // that load is the whole window: the dialog unmounts on Cancel but the
    // closure runs on. A preview committed there is persisted and survives a
    // reload, and the server accepts this persona, so nothing ever ends it.
    let release = () => {};
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let previewedListing = false;
    await page.route(
      (url) => url.pathname === "/api/orgs",
      async (route) => {
        // Only the listing asked for AS the persona waits; the app's own org
        // reads have to keep answering or the page stops working.
        if (!route.request().headers()["x-view-as"]) return route.continue();
        previewedListing = true;
        await stalled;
        await route.continue();
      },
    );

    await page.goto(addressesOf(browserCtx.org).spaceSettings("members"));
    const dialog = await openViewAs(page, "view-as-space-button");
    await dialog.locator("#view-as-space").click();
    await page.getByRole("option", { name: "Aucun espace" }).click();
    await dialog.getByTestId("view-as-submit").click();
    await expect.poll(() => previewedListing).toBe(true);

    await dialog.getByRole("button", { name: /^(Annuler|Cancel)$/ }).click();
    await expect(dialog).toHaveCount(0);

    release();

    await expect(banner(page)).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), PREVIEW_STORAGE_KEY)).toBeNull();
    // Still the owner's own authority: this entry is hidden from a member.
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await expect(page.getByTestId("view-as-space-button")).toBeVisible();

    // Nothing was persisted, so a reload has no preview to resume either.
    await page.reload();
    await expect(banner(page)).toHaveCount(0);
  });

  test("does not activate a loading preview after SPA navigation unmounts the dialog", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const at = addressesOf(browserCtx.org);
    await page.goto(at.settings());
    await page
      .locator(`a[href="${at.settings("roles")}"]`)
      .first()
      .click();
    await expect(page.getByRole("button", { name: "Actions", exact: true })).toBeVisible();

    let release = () => {};
    const stalled = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pending = false;
    await page.route(
      (url) => url.pathname === "/api/orgs",
      async (route) => {
        if (!route.request().headers()["x-view-as"]) return route.continue();
        pending = true;
        await stalled;
        await route.continue();
      },
    );

    const dialog = await openViewAs(page, "view-as-button");
    await dialog.locator("#view-as-space").click();
    await page.getByRole("option", { name: "Aucun espace" }).click();
    await dialog.getByTestId("view-as-submit").click();
    await expect.poll(() => pending).toBe(true);

    // The preceding Link made a same-document history entry: back unmounts
    // the route without closing the dialog or destroying the fetch's realm.
    await page.goBack();
    await expect(dialog).toHaveCount(0);
    const reply = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/orgs" &&
        !!response.request().headers()["x-view-as"],
    );
    release();
    await (await reply).finished();
    // Let the response's promise continuation and React's render both settle
    // before asserting absence — an immediate check can pass before activation.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }),
    );
    expect(await page.evaluate((key) => localStorage.getItem(key), PREVIEW_STORAGE_KEY)).toBeNull();
    await expect(banner(page)).toHaveCount(0);
  });

  test("previews a viewer, then gives the owner their authority back @critical", async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const agentName = `view-as-${Date.now()}`;
    await createAgent(apiClient, scope, agentName);
    const agentUrl = addressesOf(browserCtx.org).studio(
      packageRest("agent", `${scope}/${agentName}`),
    );

    // Control: the owner can run it.
    await page.goto(agentUrl);
    await expect(runButton(page).first()).toBeVisible();

    await seedRolePreview(page, {
      orgId: browserCtx.org.orgId,
      orgRole: "member",
      space: {
        spaceId: browserCtx.org.defaultSpaceId,
        role: "preset:viewer",
        roleLabel: "Lecteur",
        spaceName: "Default",
      },
    });

    // Proof the persona travelled: the server marks every response it answered
    // under one, and only those.
    const previewedSpaces = page.waitForResponse(
      // Exactly the listing: `/api/spaces/{id}/library`, still in flight from the
      // owner's load, would otherwise answer first, unmarked.
      (r) => new URL(r.url()).pathname === "/api/spaces" && r.request().method() === "GET",
    );
    await page.goto(agentUrl);
    expect((await previewedSpaces).headers()["x-view-as-active"]).toBe("1");

    await expect(banner(page)).toBeVisible();
    await expect(banner(page)).toContainText(/Membre|Member/);
    await expect(banner(page)).toContainText("Lecteur");
    await expect(banner(page)).toContainText("Default");
    await expect(runButton(page)).toHaveCount(0);

    await banner(page)
      .getByRole("button", { name: /^(Quitter|Exit)$/ })
      .click();

    await expect(banner(page)).toHaveCount(0);
    await expect(runButton(page).first()).toBeVisible();
  });

  test("explains when a saved preview cannot be restored", async ({
    authedPage: page,
    browserCtx,
  }) => {
    await page.addInitScript(
      ([key, orgId]) => {
        localStorage.setItem("appstrate:auth:signedIn", "1");
        // A stored preview no persona can be: `owner` is not a role a preview takes.
        localStorage.setItem(key, JSON.stringify({ orgId, orgRole: "owner", space: null }));
      },
      [PREVIEW_STORAGE_KEY, browserCtx.org.orgId] as const,
    );
    await page.goto(addressesOf(browserCtx.org).studio("agents"));
    await expect(page.getByText(/Relancez la prévisualisation du rôle/)).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), PREVIEW_STORAGE_KEY)).toBeNull();
  });

  test("survives a reload", async ({ authedPage: page, apiClient, browserCtx }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const agentName = `view-as-reload-${Date.now()}`;
    await createAgent(apiClient, scope, agentName);

    await seedRolePreview(page, {
      orgId: browserCtx.org.orgId,
      orgRole: "member",
      space: {
        spaceId: browserCtx.org.defaultSpaceId,
        role: "preset:viewer",
        roleLabel: "Lecteur",
        spaceName: "Default",
      },
    });
    await page.goto(
      addressesOf(browserCtx.org).studio(packageRest("agent", `${scope}/${agentName}`)),
    );
    await expect(banner(page)).toBeVisible();

    await page.reload();
    await expect(banner(page)).toBeVisible();
    await expect(runButton(page)).toHaveCount(0);
  });

  test("ends itself when the realtime stream refuses the persona", async ({
    authedPage: page,
    browserCtx,
  }) => {
    // The live stream is the one reader that RETRIES, so on an idle tab it is
    // the only thing that can notice a refusal and end the preview — without
    // this the banner keeps claiming one while the stream reconnects forever.
    // Everything else about this persona is valid.
    await page.route("**/api/orgs/*/realtime?*", (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/problem+json",
        body: JSON.stringify({ code: "view_as_forbidden", detail: "refused on the stream" }),
      }),
    );
    await seedRolePreview(page, {
      orgId: browserCtx.org.orgId,
      orgRole: "member",
      space: {
        spaceId: browserCtx.org.defaultSpaceId,
        role: "preset:viewer",
        roleLabel: "Lecteur",
        spaceName: "Default",
      },
    });

    await page.goto(addressesOf(browserCtx.org).studio("agents"));
    await expect(page.getByText(/Prévisualisation indisponible|Preview unavailable/)).toBeVisible();
    await expect(banner(page)).toHaveCount(0);
  });

  test("ends itself, with a reason, when the previewed space is gone", async ({
    browser,
    browserCtx,
    orgOnlyClient,
  }) => {
    const doomed = await createSpace(orgOnlyClient, `Doomed ${Date.now()}`);
    expect((await orgOnlyClient.delete(`/spaces/${doomed.id}`)).status()).toBe(204);

    // The page stays in the default space — only the PERSONA names the dead one,
    // so what fails is the preview, not the page.
    const context = await createAuthedContext(browser, browserCtx.auth);
    // A returning user's browser: the boot primes the org list before React
    // mounts, and that primed read is the one the refusal answers.
    await context.addInitScript(() => localStorage.setItem("appstrate:auth:signedIn", "1"));
    const page = await context.newPage();
    try {
      await seedRolePreview(page, {
        orgId: browserCtx.org.orgId,
        orgRole: "member",
        space: {
          spaceId: doomed.id,
          role: "preset:viewer",
          roleLabel: "Lecteur",
          spaceName: doomed.name,
        },
      });
      await page.goto(addressesOf(browserCtx.org).studio("agents"));

      await expect(
        page.getByText(/Prévisualisation indisponible|Preview unavailable/),
      ).toBeVisible();
      await expect(banner(page)).toHaveCount(0);
    } finally {
      await context.close();
    }
  });

  test("hides the organization invite action under a member persona", async ({
    authedPage: page,
    browserCtx,
  }) => {
    await page.goto(addressesOf(browserCtx.org).settings("members"));
    const invite = page.getByRole("button", { name: /^(Inviter un membre|Invite a member)$/ });
    await expect(invite).toBeVisible();

    await seedRolePreview(page, {
      orgId: browserCtx.org.orgId,
      orgRole: "member",
      space: null,
    });
    await page.goto(addressesOf(browserCtx.org).settings("members"));

    await expect(banner(page)).toBeVisible();
    // Nothing is left to offer: neither the button nor an Actions menu.
    await expect(page.getByRole("heading", { name: "Utilisateurs" })).toBeVisible();
    await expect(invite).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Actions", exact: true })).toHaveCount(0);
  });

  test("survives a visit to the account's connections", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const at = addressesOf(browserCtx.org);
    // Seeded on the tab's first load only: what comes back afterwards is the app's own state.
    await page.addInitScript(
      ([key, value]) => {
        if (sessionStorage.getItem("e2e:preview-seeded")) return;
        sessionStorage.setItem("e2e:preview-seeded", "1");
        localStorage.setItem(key, value);
      },
      [
        PREVIEW_STORAGE_KEY,
        JSON.stringify({
          orgId: browserCtx.org.orgId,
          orgRole: "member",
          space: null,
        }),
      ] as const,
    );
    await page.goto(at.studio("agents"));
    await expect(banner(page)).toBeVisible();

    const connections = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === "/api/me/connections" &&
        response.request().method() === "GET",
    );
    await page.goto(accountPath("connections"));
    await expect(
      page
        .getByRole("navigation", { name: "Compte", exact: true })
        .getByRole("link", { name: "Mes connexions", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    // The page's read answered, and the frames after it rendered: a refusal would be toasted by
    // now. Not `networkidle`: the change feed (`GET /api/realtime/changes`) stays open on every
    // signed-in page, so the network never goes idle.
    await connections;
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);

    await page.goto(at.studio("agents"));
    await expect(banner(page)).toBeVisible();
  });
});
