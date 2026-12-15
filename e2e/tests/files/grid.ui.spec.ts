// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { addressesOf, atPath, fileRest } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";
import { menuItem } from "../../helpers/menu.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import type { paths } from "../../../apps/web/src/api/schema.d.ts";

/** Wire shape of a single file (the list item of `GET /api/files`). */
type FileDto =
  paths["/api/files"]["get"]["responses"][200]["content"]["application/json"]["data"][number];

// Controlled file responses exercise gallery layout and capability gates without an LLM run.
function file(id: string, name: string, spaceId: string): FileDto {
  return {
    object: "file",
    id,
    uri: `appfile://${id}`,
    name,
    spaceId,
    purpose: "user_upload",
    runId: null,
    chat_session_id: null,
    packageId: null,
    mime: "image/png",
    size: 68,
    downloadable: true,
    previewable: true,
    preview_kind: "image",
    createdAt: "2026-10-16T10:00:00Z",
    expiresAt: "2099-01-01T00:00:00Z",
    capabilities: {
      visible: true,
      metadata: true,
      preview: true,
      download: true,
      keep: true,
      delete: true,
    },
  };
}

for (const appearance of [
  { width: 1440, colorScheme: "light" },
  { width: 390, colorScheme: "dark" },
] as const) {
  test(`file grid and saved table choice at ${appearance.width}px ${appearance.colorScheme}`, async ({
    authedPage: page,
    browserCtx,
  }, testInfo) => {
    await page.setViewportSize({ width: appearance.width, height: 900 });
    await page.emulateMedia({ colorScheme: appearance.colorScheme });
    const image = file("file_grid", "capture.png", browserCtx.org.defaultSpaceId);
    const opaque = {
      ...file("file_private", "Fichier privé", browserCtx.org.defaultSpaceId),
      capabilities: {
        visible: true,
        metadata: false,
        preview: false,
        download: false,
        keep: false,
        delete: false,
      },
    };
    let deleted = false;
    let kept = false;
    let imageReads = 0;
    let privateReads = 0;
    await page.route(/\/api\/files(?:[/?]|$)/, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/files") {
        const q = url.searchParams.get("q");
        const rows = deleted
          ? [opaque]
          : [{ ...image, expiresAt: kept ? null : image.expiresAt }, opaque];
        return route.fulfill({
          json: {
            object: "list",
            data: q ? rows.filter((row) => row.name.includes(q)) : rows,
            hasMore: false,
          },
        });
      }
      if (url.pathname === "/api/files/file_grid/keep") {
        kept = true;
        return route.fulfill({ json: { ...image, expiresAt: null } });
      }
      if (route.request().method() === "DELETE") {
        deleted = true;
        return route.fulfill({ status: 204 });
      }
      if (url.pathname === "/api/files/file_grid/content") {
        imageReads++;
        return route.fulfill({
          contentType: "image/png",
          body: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
            "base64",
          ),
        });
      }
      if (url.pathname === "/api/files/file_private/content") privateReads++;
      return route.fulfill({ json: { ...image, preview_url: "/api/files/file_grid/content" } });
    });
    const at = addressesOf(browserCtx.org);
    await page.goto(at.studio("files"));
    const cards = page.getByRole("button", { name: "Vue cartes", exact: true });
    const table = page.getByRole("button", { name: "Vue tableau", exact: true });
    await expect(cards).toHaveAttribute("aria-pressed", "true");
    const tile = page.getByRole("link", { name: "Ouvrir: capture.png", exact: true });
    await expect(tile).toBeVisible();
    await expect
      .poll(() =>
        tile
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true);
    await expect(
      page.getByRole("button", { name: "Plus d'actions pour Fichier privé", exact: true }),
    ).toHaveCount(0);
    expect(privateReads).toBe(0);
    expect(imageReads).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath("files-grid.png"), fullPage: true });

    // A file opens on its page, never in a modal over the list.
    await tile.click();
    await expect(page).toHaveURL(atPath(at.studio(fileRest("file_grid"))));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.goBack();
    await expect(tile).toBeVisible();

    const menu = page.getByRole("button", { name: "Plus d'actions pour capture.png", exact: true });
    await menu.click();
    await menuItem(page, "Conserver", { exact: true }).click();
    await expect.poll(() => kept).toBe(true);
    await menu.click();
    await expect(menuItem(page, "Conserver", { exact: true })).toHaveCount(0);
    const download = page.waitForEvent("download");
    await menuItem(page, "Télécharger", { exact: true }).click();
    expect((await download).suggestedFilename()).toBe("capture.png");

    const gridReads = imageReads;
    await table.click();
    const documents = page.getByRole("table", { name: "Documents", exact: true });
    await expect(documents).toBeVisible();
    // The row draws the image as a thumbnail from the grid's copy: changing view reads nothing again.
    await expect
      .poll(() =>
        documents
          .getByRole("row")
          .filter({ hasText: "capture.png" })
          .locator("img")
          .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
      )
      .toBe(true);
    await expect(
      documents.getByRole("row").filter({ hasText: "Fichier privé" }).locator("img"),
    ).toHaveCount(0);
    expect(imageReads).toBe(gridReads);
    expect(privateReads).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await page.screenshot({ path: testInfo.outputPath("files-table.png"), fullPage: true });
    await page.reload();
    await expect(table).toHaveAttribute("aria-pressed", "true");
    await cards.click();
    await page.reload();
    await expect(cards).toHaveAttribute("aria-pressed", "true");
    const search = page.getByRole("textbox", { name: /Rechercher des fichiers/ });
    await search.fill("absent");
    await expect(
      page.getByText("Aucun document ne correspond à ce filtre.", { exact: true }),
    ).toBeVisible();
    await search.fill("");
    await expect(tile).toBeVisible();
    await menu.click();
    await menuItem(page, "Supprimer", { exact: true }).click();
    const confirm = page.getByRole("alertdialog");
    await confirm.getByRole("button", { name: "Annuler", exact: true }).click();
    await expect(menu).toBeFocused();
    await menu.click();
    await menuItem(page, "Supprimer", { exact: true }).click();
    await confirm.getByRole("button", { name: "Supprimer", exact: true }).click();
    await expect(tile).toHaveCount(0);
    expect(deleted).toBe(true);
  });
}

for (const view of ["Vue cartes", "Vue tableau"]) {
  test(`gallery drops other spaces' files during a slow scope change in ${view}`, async ({
    browser,
    browserCtx,
    orgOnlyClient,
  }) => {
    const working = await createSpace(orgOnlyClient, "Gallery A");
    const other = await createSpace(orgOnlyClient, "Gallery B");
    const context = await createAuthedContext(browser, browserCtx.auth);
    const page = await context.newPage();
    const name = "only-in-b.txt";
    const row = {
      ...file("file_scope_b", name, other.id),
      previewable: false,
      preview_kind: "none",
      mime: "text/plain",
    };
    const release = Promise.withResolvers<void>();
    try {
      await page.route(/\/api\/orgs\/[^/]+\/files(?:\?|$)/, (route) =>
        route.fulfill({ json: { object: "list", data: [row], hasMore: false } }),
      );
      await page.route(/\/api\/files(?:\?|$)/, async (route) => {
        await release.promise;
        await route.fulfill({ json: { object: "list", data: [], hasMore: false } });
      });
      // « Tous les espaces »: the organization's listing.
      const at = addressesOf(browserCtx.org);
      await page.goto(at.all("files"));
      await page.getByRole("button", { name: view, exact: true }).click();
      await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
      const pending = page.waitForRequest(
        (request) => new URL(request.url()).pathname === "/api/files",
      );
      await new Sidebar(page).switchSpace(working.name);
      expect((await pending).headers()["x-space-id"]).toBe(working.id);
      await expect(page).toHaveURL(atPath(at.studio("files", working.id)));
      await expect(page.getByText(name, { exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: `Plus d'actions pour ${name}` })).toHaveCount(
        0,
      );
      release.resolve();
    } finally {
      release.resolve();
      await context.close();
    }
  });
}
