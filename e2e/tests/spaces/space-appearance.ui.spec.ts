// SPDX-License-Identifier: Apache-2.0

/**
 * A space's appearance, end to end: a team space takes a Lucide icon and a
 * colour in its settings and wears them in the switcher; a personal space has
 * no appearance nor name of its own — it has no General page and the route refuses both.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import { addressesOf, notFoundTitle } from "../../helpers/addresses.ts";

test("a team space's icon and colour, set in its settings, show in the switcher", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const spaceId = browserCtx.org.defaultSpaceId;
  const stored = async () => {
    const res = await orgOnlyClient.get(`/spaces/${spaceId}`);
    expect(res.status()).toBe(200);
    const space = await res.json();
    return { icon: space.icon as string | null, color: space.color as string | null };
  };
  const at = addressesOf(browserCtx.org);
  // The space's settings are a page of the Work shell: no dialog around them.
  const settings = page.getByRole("main");

  await page.goto(at.spaceSettings("general"));
  // The Lucide trigger is a combobox named « Icône » and its current value (the picker draws no heading).
  const iconPicker = settings.getByRole("combobox", { name: /^Icône /u });
  await expect(iconPicker).toHaveText("Choisir une icône");
  await iconPicker.click();
  await page.getByPlaceholder("Rechercher une icône Lucide…", { exact: true }).fill("rocket");
  await page.getByRole("option", { name: "Rocket", exact: true }).click();
  await expect.poll(async () => (await stored()).icon).toBe("lucide:rocket");
  await expect(iconPicker).toHaveText("Rocket");
  await settings.getByTitle("Émeraude", { exact: true }).click();
  await expect.poll(stored).toEqual({ icon: "lucide:rocket", color: "emerald" });

  await page.goto(at.studio());
  const sidebar = new Sidebar(page);
  await sidebar.openSwitcher();
  const tile = page.getByTestId(`space-item-${spaceId}`).locator('[class*="@container"]');
  await expect(tile).toHaveClass(/text-identity-emerald/);
  // The glyph, not the initials the tile falls back to.
  await expect(tile.locator("svg")).toBeVisible();
  await expect(tile).toHaveText("");
});

test("a personal space has no General page, and the route refuses an appearance or a name", async ({
  authedPage: page,
  browserCtx,
  orgOnlyClient,
}) => {
  const at = addressesOf(browserCtx.org);
  const listed = await orgOnlyClient.get("/spaces");
  expect(listed.status()).toBe(200);
  const personal = ((await listed.json()).data as Array<{ id: string; personal: boolean }>).find(
    (space) => space.personal,
  )!;
  expect(personal).toBeDefined();

  for (const body of [{ icon: "lucide:rocket" }, { name: "Mes brouillons" }]) {
    const refused = await orgOnlyClient.patch(`/spaces/${personal.id}`, body);
    expect(refused.status()).toBe(409);
    expect((await refused.json()).code).toBe("personal_space_immutable");
  }

  // The default space's settings first, then the selector moves the same page to the personal space.
  await page.goto(at.spaceSettings("general"));
  const settings = page.getByRole("main");
  // The picker's colour choice: drawn for the team space the page opens on.
  const colours = settings.getByRole("radiogroup", { name: "Couleur", exact: true });
  await expect(colours).toBeVisible();
  await new Sidebar(page).switchSpace("Mon espace");
  await expect(page).toHaveURL(at.spaceSettings("general", personal.id));
  // The page does not exist in a personal space, like its members and API keys.
  await expect(notFoundTitle(page)).toBeVisible();
  await expect(colours).toHaveCount(0);
});
