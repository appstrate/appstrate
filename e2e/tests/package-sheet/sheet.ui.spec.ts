// SPDX-License-Identifier: Apache-2.0

/**
 * A package's sheet in the Organization shell (`/o/<org>/packages/@scope/name`): what the package
 * IS for every space, its tabs per type, and the package-level actions. The Studio holds what a
 * space does with the package, one link away each way.
 * @tags @critical
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import {
  accountPath,
  addressesOf,
  atPath,
  inStudioOf,
  notFoundTitle,
  packageListRest,
  packageRest,
} from "../../helpers/addresses.ts";
import { openSheetAccess, openSheetActions, sheetAction } from "../../helpers/catalogue.ts";
import { menuItem } from "../../helpers/menu.ts";
import { chooseReachMode } from "../../helpers/reach.ts";
import { createAgent, createIntegration, createSkill } from "../../helpers/seed.ts";
import { PackageEditorPage } from "../../pages/package-editor-page.ts";

/** The sheet's tabs, in the order the header draws them (the shell's header, outside `main`). */
const tabsOf = (page: Page) => page.getByRole("banner").getByRole("tab");

test("a catalogue card opens the package's sheet, titled after it", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const agent = `sheet-agent-${Date.now()}`;
  await createAgent(apiClient, scope, agent);

  // Découvrir draws cards; a card is a link to the sheet. While the sheet is open, the
  // catalogue entry of its type is the current page.
  await page.goto(at.catalogue("agent"));
  const card = page.getByRole("link").filter({ hasText: `Test Agent ${agent}` });
  await expect(card).toHaveAttribute("href", at.packageSheet(`${scope}/${agent}`));
  await card.click();
  await expect(page).toHaveURL(atPath(at.packageSheet(`${scope}/${agent}`)));
  await expect(page).toHaveTitle(`Test Agent ${agent} · Appstrate`);
  await expect(
    page.getByRole("navigation", { name: "Catalogue" }).getByRole("link", { name: /^Agents/ }),
  ).toHaveAttribute("aria-current", "page");
});

test("a Studio skills row opens the skill's Studio page, « Voir le package » its sheet", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const skill = `sheet-skill-${Date.now()}`;
  const id = `${scope}/${skill}`;
  await createSkill(apiClient, scope, skill);

  await page.goto(at.studio(packageListRest("skill")));
  await page
    .getByRole("row")
    .filter({ hasText: `Test Skill ${skill}` })
    .click();
  await expect(page).toHaveURL(atPath(at.studio(packageRest("skill", id))));
  await expect(page).toHaveTitle(`Test Skill ${skill} · Appstrate`);
  // One tab, Aperçu, and its two cards; the agents using the skill are the sheet's « Utilisé par ».
  // The Studio's header sits in its `<main>`, so it is no banner: the page's tabs are its only ones.
  await expect(page.getByRole("tab")).toHaveText(["Aperçu"]);
  const panel = page.getByRole("tabpanel", { name: "Aperçu" });
  await expect(panel.getByRole("heading", { name: "Définition" })).toBeVisible();
  await expect(panel.getByRole("heading", { name: "Disponibilité" })).toBeVisible();
  // The trail leads back to the Studio list the page is a row of.
  const trail = page.getByRole("navigation", { name: "Fil d'Ariane" });
  await expect(trail.getByRole("link", { name: "Skills", exact: true })).toHaveAttribute(
    "href",
    at.studio(packageListRest("skill")),
  );

  await panel.getByRole("link", { name: "Voir le package", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.packageSheet(id)));
  await expect(page).toHaveTitle(`Test Skill ${skill} · Appstrate`);
  // The sheet's trail leads back to the catalogue's list; the package itself is not a link.
  // The current page is drawn as a disabled link (`aria-disabled`, no `href`): one real link.
  await expect(trail.locator("a[href]")).toHaveCount(1);
  await expect(trail).toContainText(`Test Skill ${skill}`);
  await trail.getByRole("link", { name: "Skills", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.catalogue("skill")));
});

test("each type draws its own tabs, and each tab renders", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const agent = `tabs-agent-${Date.now()}`;
  const skill = `tabs-skill-${Date.now()}`;
  await createAgent(apiClient, scope, agent);
  await createSkill(apiClient, scope, skill);

  // An agent has no « Utilisé par » (no package declares an agent); a system package no history;
  // only an integration has « Outils ».
  const cases: Array<[packageId: string, tabs: string[]]> = [
    [`${scope}/${agent}`, ["Aperçu", "Définition", "Fichiers", "Versions", "Accès"]],
    [`${scope}/${skill}`, ["Aperçu", "Définition", "Fichiers", "Versions", "Accès", "Utilisé par"]],
    ["@appstrate/slack", ["Aperçu", "Définition", "Outils", "Fichiers", "Accès", "Utilisé par"]],
  ];
  for (const [packageId, tabs] of cases) {
    await page.goto(at.packageSheet(packageId));
    await expect(tabsOf(page)).toHaveText(tabs);
    for (const label of tabs) {
      await tabsOf(page).filter({ hasText: label }).click();
      await expect(tabsOf(page).filter({ hasText: label })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const panel = page.getByRole("tabpanel", { name: label });
      await expect(panel).toBeVisible();
      await expect(panel).not.toBeEmpty();
    }
  }
});

test("a file edited on the sheet is saved, then a version is published from its Actions", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `publish-${Date.now()}`;
  const id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  const editor = new PackageEditorPage(page, addressesOf(browserCtx.org), scope, name);
  await editor.goto();

  const body = `---\nname: ${name}\ndescription: Edited on the sheet.\n---\n\nEdited.\n`;
  await editor.editFile("SKILL.md", body);
  const saved = page.waitForResponse(
    (r) => r.request().method() === "PATCH" && r.url().includes(`/api/packages/skills/`),
  );
  await editor.saveButton.click();
  expect((await saved).status()).toBe(200);
  await expect(editor.saveButton).toHaveCount(0);

  await sheetAction(page, "Créer une version");
  const dialog = page.getByRole("dialog", { name: "Créer une version" });
  const published = page.waitForResponse(
    (r) => r.request().method() === "POST" && /\/versions(\?|$)/.test(new URL(r.url()).pathname),
  );
  await dialog.getByRole("button", { name: /^Créer la version/ }).click();
  expect((await published).status()).toBe(201);
  await expect(dialog).toHaveCount(0);

  const versions = await apiClient.get(`/packages/skills/${id}/versions`);
  expect(versions.status()).toBe(200);
  expect(JSON.stringify(await versions.json())).toContain("0.1.0");
  await tabsOf(page).filter({ hasText: "Versions" }).click();
  await expect(page.getByRole("tabpanel", { name: "Versions" })).toContainText("0.1.0");
});

test("deleting a package an agent declares is refused with the reason, then offered once it is not", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const skill = `used-${Date.now()}`;
  const skillId = `${scope}/${skill}`;
  const host = `host-${Date.now()}`;
  await createSkill(apiClient, scope, skill);
  const created = await apiClient.post("/packages/agents", {
    manifest: {
      schema_version: "0.1",
      name: `${scope}/${host}`,
      display_name: `Host ${host}`,
      version: "0.1.0",
      type: "agent",
      dependencies: { skills: { [skillId]: "*" } },
    },
    content: "Uses the skill.",
  });
  expect(created.status(), await created.text()).toBe(201);

  await page.goto(at.packageSheet(skillId));
  await openSheetActions(page);
  const remove = menuItem(page, /^Supprimer/);
  await expect(remove).toBeDisabled();
  await expect(remove).toContainText("Un package de l'organisation le déclare");
  await page.keyboard.press("Escape");

  const dropped = await apiClient.delete(`/packages/agents/${scope}/${host}`);
  expect(dropped.ok(), await dropped.text()).toBe(true);
  await page.reload();
  await openSheetActions(page);
  await expect(menuItem(page, /^Supprimer/)).toBeEnabled();
});

test("« Voir le package » leads from the Studio agent page to its sheet, « Ouvrir dans le Studio » back", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `round-${Date.now()}`;
  const id = `${scope}/${name}`;
  await createAgent(apiClient, scope, name);

  await page.goto(at.studio(packageRest("agent", id)));
  // The header's id is a chip leading to the same sheet.
  await expect(
    page.getByRole("link", { name: `Voir dans le catalogue : ${id}`, exact: true }),
  ).toHaveAttribute("href", at.packageSheet(id));
  await page.getByRole("link", { name: "Voir le package", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.packageSheet(id)));

  // One link per placed space, named after it: the owner's, « Default ».
  await page.getByRole("link", { name: "Ouvrir dans le Studio : Default", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.studio(packageRest("agent", id))));
  await expect(page).toHaveURL(inStudioOf(browserCtx.org.orgSlug, browserCtx.org.defaultSpaceId));

  // An integration's Studio page has the same link; its « Connexions » tab heads the list of
  // connected accounts with « Ajouter une connexion ».
  const { id: integration } = await createIntegration(apiClient, scope, `conn-${Date.now()}`);
  const integrationPage = at.studio(packageRest("integration", integration));
  await page.goto(integrationPage);
  await page
    .getByRole("link", { name: `Voir dans le catalogue : ${integration}`, exact: true })
    .click();
  await expect(page).toHaveURL(atPath(at.packageSheet(integration)));
  await page.goto(integrationPage);
  await page.getByRole("tab", { name: "Connexions", exact: true }).click();
  await expect(page.getByText("Comptes connectés", { exact: true })).toBeVisible();
  await expect(
    page
      .getByTestId("integration-connections-table")
      .getByRole("button", { name: "Ajouter une connexion", exact: true })
      .first(),
  ).toBeVisible();
});

test("the Studio version pages answer not-found", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const agent = `ver-${Date.now()}`;
  await createAgent(apiClient, scope, agent);
  // Creating the agent published 0.1.0; a changed draft published as 0.2.0 makes 0.1.0 history
  // (the live version's own address leads back to the sheet).
  const agentPath = `/packages/agents/${scope}/${agent}`;
  const detail = await apiClient.get(agentPath);
  const { manifest } = await detail.json();
  const edited = await apiClient.patch(
    agentPath,
    { manifest: { ...manifest, description: "Second" } },
    { "If-Match": detail.headers()["etag"]! },
  );
  expect(edited.ok(), await edited.text()).toBe(true);
  const published = await apiClient.post(`${agentPath}/versions`, { version: "0.2.0" });
  expect(published.status(), await published.text()).toBe(201);

  const versionPath = at.studio(`${packageRest("agent", `${scope}/${agent}`)}/0.1.0`);
  await page.goto(versionPath);
  await expect(notFoundTitle(page)).toBeVisible();
  await expect(page).toHaveURL(atPath(versionPath));
  // The version lives on the sheet.
  await page.goto(at.packageVersion(`${scope}/${agent}`, "0.1.0"));
  await expect(notFoundTitle(page)).toHaveCount(0);
  await expect(page.getByText("Vous consultez la version 0.1.0", { exact: false })).toBeVisible();
  // Its trail: the kind's list, the package (a link back to its sheet), the version.
  const trail = page.getByRole("navigation", { name: "Fil d'Ariane" });
  await expect(trail.getByRole("link", { name: "Agents", exact: true })).toHaveAttribute(
    "href",
    at.catalogue("agent"),
  );
  await expect(trail).toContainText("v0.1.0");
  await trail.getByRole("link", { name: `Test Agent ${agent}`, exact: true }).click();
  await expect(page).toHaveURL(atPath(at.packageSheet(`${scope}/${agent}`)));
});

test("the owner moves and the access changes from the sheet, each write naming its space", async ({
  authedPage: page,
  apiClient,
  orgOnlyClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `governed-${Date.now()}`;
  const id = `${scope}/${name}`;
  await createAgent(apiClient, scope, name);
  const beta = await orgOnlyClient.post("/spaces", { name: `Beta ${Date.now()}` });
  expect(beta.status()).toBe(201);
  const { id: betaId, name: betaName } = await beta.json();
  // Work in Beta first: the last single space is then not the package's home, which the writes
  // below name.
  await page.goto(at.studio("dashboard", betaId));
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("appstrate:web:lastSpace") ?? ""))
    .toContain(betaId);

  await page.goto(at.packageSheet(id));
  await openSheetAccess(page);
  await chooseReachMode(page, "audience-space", "chosen");
  await page.getByTestId(`audience-space-${betaId}`).click();
  const access = page.waitForResponse(
    (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith("/access"),
  );
  await page.getByTestId("audience-submit").click();
  const accessResponse = await access;
  expect(accessResponse.status(), await accessResponse.text()).toBe(200);
  // The package's home names the write: `Default`, where it was created.
  expect(accessResponse.request().headers()["x-space-id"]).toBe(browserCtx.org.defaultSpaceId);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);

  await openSheetAccess(page);
  await page.locator("#audience-owner-select").click();
  await page.getByRole("option", { name: new RegExp(betaName) }).click();
  const moved = page.waitForResponse(
    (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith("/home"),
  );
  await page.getByTestId("audience-submit").click();
  const movedResponse = await moved;
  expect(movedResponse.status(), await movedResponse.text()).toBe(200);
  // The move is written from the home it leaves.
  expect(movedResponse.request().headers()["x-space-id"]).toBe(browserCtx.org.defaultSpaceId);
  await expect(page.getByTestId("audience-submit")).toHaveCount(0);
  const detail = await apiClient.withSpace(betaId).get(`/packages/agents/${id}`);
  expect((await detail.json()).home_space_id).toBe(betaId);
});

test("every shell names the page in the tab's title", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `titled-${Date.now()}`;
  await createAgent(apiClient, scope, name);
  // Studio, a package sheet, Organization settings, « Moi ici », a space's settings, Account.
  const pages: Array<[path: string, title: RegExp]> = [
    [at.studio(packageListRest("agent")), /^Agents · Appstrate$/],
    [at.packageSheet(`${scope}/${name}`), new RegExp(`^Test Agent ${name} · Appstrate$`)],
    [at.settings("members"), /^Utilisateurs · Appstrate$/],
    [at.me("access"), /^Mon accès · Appstrate$/],
    [at.spaceSettings("general"), /^Général · Appstrate$/],
    [accountPath("general"), /^Général · Appstrate$/],
  ];
  for (const [path, title] of pages) {
    await page.goto(path);
    await expect(page).toHaveTitle(title);
  }
});
