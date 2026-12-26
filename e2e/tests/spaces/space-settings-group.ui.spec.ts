// SPDX-License-Identifier: Apache-2.0

/**
 * The Studio sidebar's group « Réglages », after Activité and Construire: « Espace », then
 * « Organisation ». In a space, « Espace » (named « Réglages de l'espace ») opens the space's
 * settings and its « ⋯ » lists their pages; under « Tous les espaces » (named « Réglages d'un
 * espace ») it opens a menu of the spaces: a mouse click on one opens its settings, a key or a
 * touch its submenu of pages. Nothing in the chat. A settings page holds its title in the content, the header band the trail alone.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, accountPath, addressesOf, atPath } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";

const PAGES = ["Général", "Membres", "Clés API", "Webhooks", "Utilisateurs finaux"];

const sidebar = (page: Page) => page.locator("#app-sidebar");
const entry = (page: Page) =>
  sidebar(page).getByRole("link", { name: "Réglages de l'espace", exact: true });
const organizationEntry = (page: Page) =>
  sidebar(page).getByRole("link", { name: "Paramètres de l'organisation", exact: true });
const pagesButton = (page: Page) =>
  sidebar(page).getByRole("button", { name: "Pages des réglages de l'espace", exact: true });
const spacesButton = (page: Page) =>
  sidebar(page).getByRole("button", { name: "Réglages d'un espace", exact: true });
const menuItem = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });
/** The open menu listing a space's pages. */
const pagesMenu = (page: Page) => page.getByRole("menu").filter({ has: menuItem(page, "Général") });

/** The last group of the sidebar: the assistant's entry, `space`'s, the organization's. */
async function expectSettingsGroupLast(page: Page, space: Locator) {
  await expect(sidebar(page).locator('[data-sidebar="group-label"]')).toHaveText([
    "Activité",
    "Construire",
    "Réglages",
  ]);
  const group = sidebar(page)
    .locator('[data-sidebar="group"]')
    .filter({
      has: page.locator('[data-sidebar="group-label"]').getByText("Réglages", { exact: true }),
    });
  const entries = group.locator('[data-sidebar="menu-button"]');
  await expect(entries).toHaveText(["Mon assistant", "Espace", "Organisation"]);
  await expect(entries.nth(1).and(space)).toHaveCount(1);
  await expect(entries.last().and(organizationEntry(page))).toHaveCount(1);
}

/** The page's one h1 is in the content; the header band holds the trail, no element in its slots. */
async function expectTitleInContent(page: Page, title: string) {
  const heading = page.getByRole("heading", { level: 1 });
  await expect(
    page.getByRole("main").getByRole("heading", { level: 1, name: title, exact: true }),
  ).toBeVisible();
  await expect(heading).toHaveCount(1);
  const header = page.locator("header").filter({ has: page.locator("[data-header-lead]") });
  await expect(header.locator("[data-header-lead] > *")).toHaveCount(0);
  await expect(header.locator("[data-header-actions] > *")).toHaveCount(0);
  await expect(header.getByRole("tab")).toHaveCount(0);
  return header.getByRole("navigation", { name: "Fil d'Ariane" });
}

/** Presses ArrowDown in the open menu until `item` holds the focus. */
async function arrowDownTo(page: Page, item: Locator) {
  await expect(page.locator('[role="menuitem"]:focus')).toHaveCount(1);
  for (let step = 0; step < 10; step++) {
    if (await item.evaluate((node) => node === document.activeElement)) return;
    await page.keyboard.press("ArrowDown");
  }
  await expect(item).toBeFocused();
}

test("in a space the entry opens the settings and its « ⋯ » lists their pages", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio("agents"));
  await expect(entry(page)).toHaveAttribute("href", at.studio("settings"));
  await expect(entry(page)).not.toHaveAttribute("data-active", "true");
  await expectSettingsGroupLast(page, entry(page));
  await expect(organizationEntry(page)).toHaveAttribute("href", at.settings());
  await expect(spacesButton(page)).toHaveCount(0);

  // From the keyboard, pointer away: Tab reveals the « ⋯ », Enter opens its pages, Échap returns.
  await page.getByRole("main").hover();
  await entry(page).focus();
  await page.keyboard.press("Tab");
  await expect(pagesButton(page)).toBeFocused();
  await expect(pagesButton(page)).toHaveCSS("opacity", "1");
  await page.keyboard.press("Enter");
  await expect(pagesMenu(page).getByRole("menuitem")).toHaveText(PAGES);
  await expect(menuItem(page, "Général")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menuItem(page, "Membres")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(pagesMenu(page)).toHaveCount(0);
  await expect(pagesButton(page)).toBeFocused();

  // Under a mouse the « ⋯ » is a 24 px box, shown once its row is hovered.
  await page.getByRole("main").hover();
  await pagesButton(page).blur();
  await expect(pagesButton(page)).toHaveCSS("opacity", "0");
  await entry(page).hover();
  await expect(pagesButton(page)).toHaveCSS("opacity", "1");
  await expect(pagesButton(page)).toHaveCSS("width", "24px");
  await expect(pagesButton(page)).toHaveCSS("height", "24px");
  await pagesButton(page).click();
  const menu = pagesMenu(page);
  await expect(menu.getByRole("menuitem")).toHaveText(PAGES);
  await expect(menu.locator('[aria-current="page"]')).toHaveCount(0);

  // A page of the menu opens, the entry marked current on it.
  await menu.getByRole("menuitem", { name: "Membres", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("members")));
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(entry(page)).toHaveAttribute("data-active", "true");
  await expect(entry(page)).toHaveAttribute("aria-current", "page");

  // Reopened, the menu marks the page on screen.
  await entry(page).hover();
  await pagesButton(page).click();
  await expect(menuItem(page, "Membres")).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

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

  const trail = await expectTitleInContent(page, "Réglages de l'espace");
  const heading = page.getByRole("heading", {
    level: 1,
    name: "Réglages de l'espace",
    exact: true,
  });
  await expect(heading.locator("..")).toContainText(space.name);
  await expect(trail).toHaveText(/Réglages de l'espace.*Membres$/);

  // The pages are a row of tabs under the title, the one on screen selected.
  const entries = page.getByRole("tablist", { name: "Réglages de l'espace", exact: true });
  await expect(entries.getByRole("tab")).toHaveText(PAGES);
  await expect(entries.getByRole("tab", { name: "Membres", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await entries.getByRole("tab", { name: "Webhooks", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("webhooks")));
  await expect(entries.getByRole("tab", { name: "Webhooks", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(trail).toHaveText(/Réglages de l'espace.*Webhooks$/);
  await expect(heading).toBeVisible();
});

test("organization and account settings pages hold their title in the content, the header band the trail alone", async ({
  authedPage: page,
  browserCtx,
}) => {
  await page.goto(addressesOf(browserCtx.org).settings("members"));
  await expectTitleInContent(page, "Utilisateurs");
  await page.goto(accountPath("general"));
  await expectTitleInContent(page, "Général");
});

/** Opens « Tous les espaces » with a second space; returns its row in the menu of the spaces. */
async function openAllSpaces(
  page: Page,
  browserCtx: { org: { orgSlug: string; defaultSpaceId: string } },
  orgOnlyClient: Parameters<typeof createSpace>[0],
) {
  const at = addressesOf(browserCtx.org);
  const target = await createSpace(orgOnlyClient, `Réglages cible ${Date.now()}`);
  await page.goto(at.all("agents"));
  await expect(spacesButton(page)).toHaveAttribute("aria-haspopup", "menu");
  return { at, target, spaceItem: menuItem(page, target.name) };
}

test("under « Tous les espaces » a mouse click on a space opens its settings, its submenu its pages", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { at, target, spaceItem } = await openAllSpaces(page, browserCtx, orgOnlyClient);
  await expectSettingsGroupLast(page, spacesButton(page));
  await expect(entry(page)).toHaveCount(0);
  await expect(pagesButton(page)).toHaveCount(0);

  await spacesButton(page).click();
  await expect(spaceItem).toHaveAttribute("aria-haspopup", "menu");
  await expect(spaceItem).toHaveAttribute("href", at.studio("settings", target.id));
  await expect(menuItem(page, "Tous les espaces de l'organisation…")).toHaveAttribute(
    "href",
    at.settings("spaces"),
  );

  // Hovered, a space opens its submenu; a page picked there enters that space's page.
  await spaceItem.hover();
  await expect(pagesMenu(page).getByRole("menuitem")).toHaveText(PAGES);
  await menuItem(page, "Membres").click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("members", target.id)));
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(entry(page)).toHaveAttribute("data-active", "true");
  await expect(spacesButton(page)).toHaveCount(0);

  // The space itself, clicked, enters its settings' index: Général for its owner.
  await page.goto(at.all("agents"));
  await spacesButton(page).click();
  await spaceItem.click();
  await expect(page).toHaveURL(atPath(at.spaceSettings("general", target.id)));
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("under « Tous les espaces » a key on a space opens its submenu, a key on a page enters it", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const { at, target, spaceItem } = await openAllSpaces(page, browserCtx, orgOnlyClient);
  const url = page.url();
  await spacesButton(page).press("Enter");
  await arrowDownTo(page, spaceItem);

  // ArrowRight opens its pages, ArrowLeft closes them back onto the space.
  await page.keyboard.press("ArrowRight");
  await expect(menuItem(page, "Général")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(pagesMenu(page)).toHaveCount(0);
  await expect(spaceItem).toBeFocused();

  // Enter opens them too and stays put; Enter on a page enters it.
  await page.keyboard.press("Enter");
  await expect(pagesMenu(page).getByRole("menuitem")).toHaveText(PAGES);
  await expect(menuItem(page, "Général")).toBeFocused();
  expect(page.url()).toBe(url);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(atPath(at.spaceSettings("general", target.id)));
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test.describe("on a touchscreen", () => {
  test.use({ hasTouch: true });

  test("the « ⋯ » shows without hover, and a tap on a space opens its submenu without leaving", async ({
    authedPage: page,
    browserCtx,
    orgOnlyClient,
  }) => {
    const at = addressesOf(browserCtx.org);
    await page.goto(at.studio("agents"));
    // The premise: Chromium's touch emulation drops the fine, hovering pointer `desktop-pointer` asks.
    expect(
      await page.evaluate(() => matchMedia("(pointer: fine) and (hover: hover)").matches),
    ).toBe(false);
    await expect(pagesButton(page)).toHaveCSS("opacity", "1");
    await pagesButton(page).tap();
    await expect(pagesMenu(page).getByRole("menuitem")).toHaveText(PAGES);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    const { spaceItem } = await openAllSpaces(page, browserCtx, orgOnlyClient);
    const url = page.url();
    await spacesButton(page).tap();
    await spaceItem.tap();
    await expect(pagesMenu(page).getByRole("menuitem")).toHaveText(PAGES);
    expect(page.url()).toBe(url);
  });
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
    await expect(organizationEntry(page), space).toHaveCount(0);
  }
});
