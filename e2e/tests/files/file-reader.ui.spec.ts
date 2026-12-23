// SPDX-License-Identifier: Apache-2.0

/**
 * The file reader page (`/o/<org>/s/<space>/files/:fileId`) (#2056).
 *
 * Files are not creatable through a public endpoint (they come from agent runs and chat uploads),
 * so, like `grid.ui.spec.ts`, the file routes are answered by `context.route`. The
 * not-a-member case needs no stub: a file id that nobody can read is refused by the real server.
 * Mocks are installed on the browser CONTEXT, since the reader opened by "Ouvrir dans un nouvel
 * onglet" lives in a second page.
 */

import type { BrowserContext } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { registerUser, createOrg, createSpace } from "../../helpers/seed.ts";
import { Sidebar } from "../../pages/sidebar.ts";
import { addressesOf, atPath, fileRest, notFoundTitle, runRest } from "../../helpers/addresses.ts";
import { mockRunTranscript } from "../../helpers/chat-transcript.ts";
import { stubRunTree } from "../../helpers/run-tree.ts";
import { menuItem } from "../../helpers/menu.ts";
import type { paths } from "../../../apps/web/src/api/schema.d.ts";

/** Wire shape of a single file (the list item of `GET /api/files`). */
type FileDto =
  paths["/api/files"]["get"]["responses"][200]["content"]["application/json"]["data"][number];

type StubFile = FileDto & { preview_url?: string };

function file(
  id: string,
  name: string,
  spaceId: string,
  mime: string,
  previewKind: FileDto["preview_kind"],
): StubFile {
  return {
    object: "file",
    id,
    uri: `appfile://${id}`,
    name,
    spaceId,
    purpose: "agent_output",
    runId: null,
    chat_session_id: null,
    packageId: null,
    agent_name: null,
    mime,
    size: 120,
    preview_kind: previewKind,
    createdAt: "2026-10-16T10:00:00Z",
    expiresAt: "2099-01-01T00:00:00Z",
    capabilities: {
      metadata: true,
      preview: true,
      download: true,
      keep: true,
      delete: true,
    },
  };
}

const HTML_BODY = `<!doctype html><html><head><title>Rapport</title></head><body><h1 id="hello">Bonjour depuis le rapport</h1></body></html>`;

/** Which door a single-file read went through: the space's, or the organization's (every space). */
type FileDoor = "space" | "org";

interface StubOptions {
  files: StubFile[];
  /** Receives the `X-Space-Id` header and the door of every single-file read. */
  onFileRead?: (id: string, spaceId: string | undefined, door: FileDoor) => void;
  /** Receives what is asked under a file (`content`, `keep`) and its `X-Space-Id` header. */
  onFileUse?: (use: string, spaceId: string | undefined) => void;
}

/** `/api/files[/<id>[/<sub>]]` and `/api/orgs/<org>/files[/<id>[/<sub>]]`. */
const FILE_ROUTE = /^\/api\/(orgs\/[^/]+\/)?files(?:\/([^/]+)(?:\/(.+))?)?$/;

async function stubFiles(context: BrowserContext, opts: StubOptions) {
  await context.route(/\/preview\/files\/[^/?]+/, (route) =>
    route.fulfill({ contentType: "text/html; charset=utf-8", body: HTML_BODY }),
  );
  await context.route(/\/api\/(?:orgs\/[^/]+\/)?files(?:[/?]|$)/, async (route) => {
    const match = FILE_ROUTE.exec(new URL(route.request().url()).pathname);
    if (!match) return route.fallback();
    const [, org, id, sub] = match;
    if (id === undefined) {
      const { files } = opts;
      return route.fulfill({
        json: { object: "list", data: files, total: files.length, hasMore: false },
      });
    }
    const found = opts.files.find((f) => f.id === id);
    if (!found) return route.fulfill({ status: 404, json: { code: "not_found" } });
    if (sub === undefined) {
      opts.onFileRead?.(id, route.request().headers()["x-space-id"], org ? "org" : "space");
      return route.fulfill({ json: { ...found, preview_url: `/preview/files/${id}?token=e2e` } });
    }
    opts.onFileUse?.(sub, route.request().headers()["x-space-id"]);
    if (sub === "content") {
      return route.fulfill({ contentType: "text/markdown", body: "# Bonjour depuis le run" });
    }
    if (sub === "keep") return route.fulfill({ json: { ...found, expiresAt: null } });
    return route.fulfill({ status: 404, json: { code: "not_found" } });
  });
}

test.describe("file reader page", () => {
  test("renders HTML in the sandboxed iframe and opens from the Files list, its crumb leading back", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { defaultSpaceId } = browserCtx.org;
    const at = addressesOf(browserCtx.org);
    const html = file("file_html", "rapport.html", defaultSpaceId, "text/html", "html");
    await stubFiles(page.context(), { files: [html] });

    // Reader page: the iframe is isolated and its body is the RENDERED page.
    await page.goto(at.studio(fileRest("file_html")));
    await expect(page.getByText("Ce contenu s'exécute dans un cadre isolé.")).toBeVisible();
    const frame = page.locator("iframe[title]").first();
    await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
    const body = page.frameLocator("iframe[sandbox]").locator("body");
    await expect(body.locator("#hello")).toHaveText("Bonjour depuis le rapport");
    await expect(body).not.toContainText("<html>");
    // The new-tab action is hidden on the reader itself.
    await expect(page.getByRole("button", { name: "Ouvrir dans un nouvel onglet" })).toHaveCount(0);

    // The Files list opens the same page, whatever the view; its crumb leads back to the list.
    await page.goto(at.studio("files"));
    await page
      .getByRole("link", { name: /rapport\.html/ })
      .first()
      .click();
    await expect(page).toHaveURL(atPath(at.studio(fileRest("file_html"))));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page
      .locator("nav[data-trail]")
      .getByRole("link", { name: "Fichiers", exact: true })
      .click();
    await expect(page).toHaveURL(atPath(at.studio("files")));
  });

  test("a link to a file of another space opens it in that space, read there", async ({
    authedPage: page,
    browserCtx,
    apiClient,
  }) => {
    const at = addressesOf(browserCtx.org);
    const other = await createSpace(apiClient, "Autre espace");
    const reads: Array<string | undefined> = [];
    await stubFiles(page.context(), {
      files: [file("file_other", "autre.html", other.id, "text/html", "html")],
      onFileRead: (_id, spaceId) => reads.push(spaceId),
    });

    await page.goto(at.studio("files"));
    const sidebar = new Sidebar(page);
    // The space label renders once the spaces query lands.
    await expect(sidebar.switcherButton).toContainText("Default");

    // The link names the file's space: the reader opens there, and the address keeps it.
    const link = at.studio(fileRest("file_other"), other.id);
    await page.goto(link);
    await expect(page.getByText("autre.html", { exact: true }).first()).toBeVisible();
    await expect(page.frameLocator("iframe[sandbox]").locator("#hello")).toBeVisible();
    await expect(page).toHaveURL(atPath(link));

    // The read was made in the LINK's space, which the switcher now names.
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads)).toEqual(new Set([other.id]));
    await expect(sidebar.switcherButton).toContainText(other.name);
  });

  test("under « Tous les espaces » the reader finds the file through the organization, and stays there", async ({
    authedPage: page,
    browserCtx,
    apiClient,
  }) => {
    const at = addressesOf(browserCtx.org);
    const other = await createSpace(apiClient, "Autre espace");
    const reads: Array<{ space: string | undefined; door: FileDoor }> = [];
    await stubFiles(page.context(), {
      files: [file("file_all", "partout.html", other.id, "text/html", "html")],
      onFileRead: (_id, space, door) => reads.push({ space, door }),
    });

    const link = at.all(fileRest("file_all"));
    await page.goto(link);
    await expect(page.frameLocator("iframe[sandbox]").locator("#hello")).toBeVisible();
    // The page names the file's space, the address keeps « Tous les espaces ».
    await expect(page.getByText(other.name, { exact: true }).first()).toBeVisible();
    await expect(page).toHaveURL(atPath(link));
    // Every read went through the organization's door, naming no space.
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every((read) => read.door === "org" && read.space === undefined)).toBe(true);
  });

  test("a run read under « Tous les espaces » shows and keeps its file in the run's space", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { defaultSpaceId } = browserCtx.org;
    const report = file("file_report", "rapport.md", defaultSpaceId, "text/markdown", "text");
    const uses: Array<[string, string | undefined]> = [];
    await stubRunTree(page, defaultSpaceId);
    await mockRunTranscript(page, "veille", []);
    await stubFiles(page.context(), {
      files: [{ ...report, runId: "veille" }],
      onFileUse: (...use) => uses.push(use),
    });

    await page.goto(
      `${addressesOf(browserCtx.org).all(runRest("@acme/veille", "veille"))}#results`,
    );
    await expect(page.getByRole("heading", { name: "Bonjour depuis le run" })).toBeVisible();
    await page.getByRole("button", { name: "Plus d'actions pour rapport.md" }).click();
    await menuItem(page, "Conserver", { exact: true }).click();
    await expect.poll(() => uses.map(([use]) => use)).toContain("keep");
    expect(new Set(uses.map(([, space]) => space))).toEqual(new Set([defaultSpaceId]));
  });

  test("a file nobody can read shows « Fichier introuvable ou inaccessible »", async ({
    authedPage: page,
    browserCtx,
  }) => {
    // No stub: the real server refuses a file id it cannot find for this reader.
    await page.goto(addressesOf(browserCtx.org).studio(fileRest("file_nobody")));
    await expect(page.getByText("Fichier introuvable ou inaccessible")).toBeVisible();
    await expect(page.locator("iframe")).toHaveCount(0);
  });

  test("a non-member of the organization gets the not-found screen for its file's address", async ({
    browser,
    request,
    browserCtx,
  }) => {
    // The address names an organization the reader does not belong to: it does not resolve.
    const outsider = await registerUser(request, { name: "Outsider" });
    await createOrg(request, outsider.cookie);
    const context = await createAuthedContext(browser, outsider);
    try {
      const page = await context.newPage();
      await page.goto(addressesOf(browserCtx.org).studio(fileRest("file_nobody")));
      await expect(notFoundTitle(page)).toBeVisible();
      await expect(page.locator("iframe")).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});
