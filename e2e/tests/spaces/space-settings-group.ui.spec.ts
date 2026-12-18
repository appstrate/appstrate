// SPDX-License-Identifier: Apache-2.0

/**
 * A space's settings are one entry of the Studio sidebar, in a group « Espace » right after
 * Construire, headed as the other groups are (no rule). In a space, « Réglages » (named « Réglages
 * de l'espace ») opens them and its « ⋯ » lists their pages (Général, Membres, Clés API, Webhooks,
 * Utilisateurs finaux); under « Tous les espaces », « Réglages d'un espace » opens a menu of the
 * spaces, each leading to its settings and a submenu of its pages. Nothing in the chat. On the
 * page, the header band carries the trail alone: the title « Réglages de l'espace » and the row of
 * pages open the content.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";

const PAGES = ["Général", "Membres", "Clés API", "Webhooks", "Utilisateurs finaux"];

const sidebar = (page: Page) => page.locator("#app-sidebar");
const entry = (page: Page) =>
  sidebar(page).getByRole("link", { name: "Réglages de l'espace", exact: true });
const pagesButton = (page: Page) =>
  sidebar(page).getByRole("button", { name: "Pages des réglages de l'espace", exact: true });
const spacesButton = (page: Page) =>
  sidebar(page).getByRole("button", { name: "Réglages d'un espace", exact: true });
const group = (page: Page, heading: string) =>
  sidebar(page)
    .locator('[data-sidebar="group"]')
    .filter({
      has: page.locator('[data-sidebar="group-label"]').getByText(heading, { exact: true }),
    });

/** The group « Espace » shows, holds the entry, and follows Construire's with no rule between. */
async function expectSpaceGroupAfterBuild(page: Page, role: "link" | "button", name: string) {
  const space = group(page, "Espace");
  await expect(space.locator('[data-sidebar="group-label"]')).toBeVisible();
  await expect(space.getByRole(role, { name, exact: true })).toHaveCount(1);
  const next = group(page, "Construire").locator("xpath=following-sibling::*[1]");
  await expect(next.locator('[data-sidebar="group-label"]')).toHaveText("Espace");
  await expect(sidebar(page).locator('[data-sidebar="separator"]')).toHaveCount(0);
}

test("in a space the entry opens the settings and its « ⋯ » lists their pages", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio("agents"));
  await expect(entry(page)).toHaveAttribute("href", at.studio("settings"));
  await expect(entry(page)).not.toHaveAttribute("data-active", "true");
  // Headed by the group « Espace », the entry reads « Réglages », its name the full one.
  await expectSpaceGroupAfterBuild(page, "link", "Réglages de l'espace");
  await expect(entry(page)).toHaveText("Réglages");
  // The former « Espace de travail » group, and its five links, are gone.
  await expect(sidebar(page).getByText("Espace de travail", { exact: true })).toHaveCount(0);
  for (const name of PAGES) {
    await expect(sidebar(page).getByRole("link", { name, exact: true }), name).toHaveCount(0);
  }
  await expect(spacesButton(page)).toHaveCount(0);

  // Under a mouse the « ⋯ » shows once its row is hovered.
  await expect(pagesButton(page)).toHaveCSS("opacity", "0");
  await entry(page).hover();
  await expect(pagesButton(page)).toHaveCSS("opacity", "1");
  await pagesButton(page).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(PAGES);
  await expect(menu.locator('[aria-current="page"]')).toHaveCount(0);

  // A page of the menu opens, the entry marked current on it.
  await menu.getByRole("menuitem", { name: "Membres", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("members")));
  await expect(menu).toHaveCount(0);
  await expect(entry(page)).toHaveAttribute("data-active", "true");
  await expect(entry(page)).toHaveAttribute("aria-current", "page");

  // Reopened, the menu marks the page on screen; Échap closes it and gives the focus back.
  await entry(page).hover();
  await pagesButton(page).click();
  await expect(menu.getByRole("menuitem", { name: "Membres", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(pagesButton(page)).toBeFocused();

  // The label leads to the settings' index, which lands on their first page.
  await entry(page).click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("general")));
  await expect(entry(page)).toHaveAttribute("data-active", "true");
});

test("a space's settings page carries its title and its pages in the content, the trail alone in the header", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  const space = await (await orgOnlyClient.get(`/spaces/${browserCtx.org.defaultSpaceId}`)).json();
  await page.goto(at.spaceSettings("members"));

  const heading = page.getByRole("heading", {
    level: 1,
    name: "Réglages de l'espace",
    exact: true,
  });
  await expect(heading).toBeVisible();
  await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
  // The space is named beside the title.
  await expect(page.locator("[data-page-header]")).toContainText(space.name);

  // The header band: the trail « Réglages de l'espace › Membres », no title, action or tab.
  const header = page.locator("header").filter({ has: page.locator("[data-header-lead]") });
  await expect(header.getByRole("heading")).toHaveCount(0);
  await expect(header.locator("[data-header-lead]")).toBeEmpty();
  await expect(header.locator("[data-header-actions]")).toBeEmpty();
  await expect(header.getByRole("tab")).toHaveCount(0);
  const trail = header.getByRole("navigation", { name: "Fil d'Ariane" });
  await expect(
    trail.getByRole("link", { name: "Réglages de l'espace", exact: true }),
  ).toBeVisible();
  await expect(trail).toContainText("Membres");

  // The pages are a row of tabs under the title, the one on screen selected.
  const tabs = page.getByRole("main").getByRole("tab");
  await expect(tabs).toHaveText(PAGES);
  await expect(page.getByRole("tab", { name: "Membres", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.getByRole("tab", { name: "Webhooks", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("webhooks")));
  await expect(page.getByRole("tab", { name: "Webhooks", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(trail).toContainText("Webhooks");
  await expect(heading).toBeVisible();
});

test("under « Tous les espaces » the entry opens a menu of the spaces, each leading to its settings and a submenu of its pages", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  const target = await createSpace(orgOnlyClient, `Réglages cible ${Date.now()}`);
  await page.goto(at.all("agents"));
  await expect(spacesButton(page)).toHaveAttribute("aria-haspopup", "menu");
  await expectSpaceGroupAfterBuild(page, "button", "Réglages d'un espace");
  await expect(entry(page)).toHaveCount(0);
  await expect(pagesButton(page)).toHaveCount(0);

  await spacesButton(page).click();
  const spaceItem = page.getByRole("menuitem").filter({ hasText: target.name });
  await expect(spaceItem).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Tous les espaces de l'organisation…", exact: true }),
  ).toHaveAttribute("href", at.settings("spaces"));

  // A space's submenu lists its pages; picking one enters that space's page.
  await spaceItem.hover();
  const membres = page.getByRole("menuitem", { name: "Membres", exact: true });
  await expect(membres).toBeVisible();
  for (const name of PAGES) {
    await expect(page.getByRole("menuitem", { name, exact: true }), name).toBeVisible();
  }
  await membres.click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("members", target.id)));
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(entry(page)).toHaveAttribute("data-active", "true");
  await expect(spacesButton(page)).toHaveCount(0);

  // The space itself, clicked, enters its settings' index: Général for its owner.
  await page.goto(at.all("agents"));
  await spacesButton(page).click();
  await expect(spaceItem).toHaveAttribute("href", at.studio("settings", target.id));
  await spaceItem.click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("general", target.id)));
  await expect(page.getByRole("menu")).toHaveCount(0);

  // From the keyboard, ArrowRight opens its pages, ArrowLeft goes back, Enter enters the space's.
  // The pointer is moved off first: left on the row the last click hit, its hover would reopen
  // the submenu ArrowLeft closes.
  await page.goto(at.all("agents"));
  await page.mouse.move(0, 0);
  await spacesButton(page).press("Enter");
  await spaceItem.focus();
  await page.keyboard.press("ArrowRight");
  await expect(membres).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await expect(membres).toHaveCount(0);
  await expect(spaceItem).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(atPath(at.spaceSettings("general", target.id)));
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("the chat carries no settings entry, in a space or under « Tous les espaces »", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  for (const space of [browserCtx.org.defaultSpaceId, ALL_SPACES]) {
    await page.goto(at.chat(space));
    // The chat has drawn before its absence is read: an absence holds as soon as nothing rendered.
    await expect(composer, space).toBeVisible();
    await expect(entry(page), space).toHaveCount(0);
    await expect(spacesButton(page), space).toHaveCount(0);
  }
});
