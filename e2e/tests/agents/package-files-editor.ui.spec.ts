// SPDX-License-Identifier: Apache-2.0

/** Shared file editor against the real API. @tags @critical */
import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSkill, createSpace, registerUser } from "../../helpers/seed.ts";
import { E2E_BASE_URL } from "../../helpers/base-url.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import { PackageEditorPage } from "../../pages/package-editor-page.ts";
import {
  addressesOf,
  atPath,
  packageListRest,
  packageRest,
  type PackageKind,
} from "../../helpers/addresses.ts";
import { apiIntegrationManifest } from "../../../apps/api/test/helpers/integration-manifests.ts";

/** The Studio's route segment of each kind, as `PackageEditorPage` takes it. */
const KIND: Record<string, PackageKind> = {
  skills: "skill",
  agents: "agent",
  integrations: "integration",
};

/** The file editor of `scope/name`: the « Fichiers » tab of its sheet. */
function editorOf(
  page: import("@playwright/test").Page,
  org: { orgSlug: string; defaultSpaceId: string },
  scope: string,
  name: string,
) {
  return new PackageEditorPage(page, addressesOf(org), scope, name);
}

interface FileEntry {
  path: string;
  inline?: string;
}
async function listFiles(client: ApiClient, id: string): Promise<FileEntry[]> {
  const response = await client.get(`/packages/${id}/files`);
  expect(response.status()).toBe(200);
  return (await response.json()).data;
}
async function writeElsewhere(client: ApiClient, id: string, path: string, text: string) {
  const before = await client.get(`/packages/skills/${id}`);
  const response = await client.patch(
    `/packages/skills/${id}`,
    { operations: [{ op: "write", path, text }] },
    { "If-Match": before.headers()["etag"]! },
  );
  expect(response.status()).toBe(200);
}

for (const type of ["skills", "agents", "integrations"]) {
  test(`${type}: stages a file and saves manifest and files in one PATCH`, async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const name = `files-${Date.now()}`;
    const id = `${scope}/${name}`;
    if (type === "skills") await createSkill(apiClient, scope, name);
    else if (type === "agents") await createAgent(apiClient, scope, name);
    else if (type === "integrations") {
      const response = await apiClient.post("/packages/integrations", {
        manifest: apiIntegrationManifest({ name: id, auths: { api_key: { type: "api_key" } } }),
        content: "",
      });
      expect(response.status()).toBe(201);
    }
    const editor = editorOf(page, browserCtx.org, scope, name);
    await editor.goto();
    await editor.createFile("scripts/run.py");
    await editor.editFile("scripts/run.py", "print(1)");
    expect((await listFiles(apiClient, id)).map((entry) => entry.path)).not.toContain(
      "scripts/run.py",
    );
    const writes: Record<string, unknown>[] = [];
    page.on("request", (request) => {
      if (request.method() === "PATCH" && request.url().includes(`/api/packages/${type}/`))
        writes.push(request.postDataJSON());
    });
    await editor.saveButton.click();
    // Saved in place: the bar of pending changes leaves, the section stays.
    await expect(editor.saveButton).toHaveCount(0);
    await expect(editor.fileRow("scripts/run.py")).toBeVisible();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      manifest: { name: id },
      operations: [{ op: "write", path: "scripts/run.py", text: "print(1)" }],
    });
    expect(
      (await listFiles(apiClient, id)).find((entry) => entry.path === "scripts/run.py")?.inline,
    ).toBe("print(1)");
  });
}

test("rename, delete and discard leave server files unchanged until Save", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`,
    name = `move-${Date.now()}`,
    id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  await writeElsewhere(apiClient, id, "run.py", "print(1)");
  const editor = editorOf(page, browserCtx.org, scope, name);
  await editor.goto();
  await editor.renameFile("run.py", "main.py");
  await editor.deleteFile("main.py");
  expect((await listFiles(apiClient, id)).map((entry) => entry.path)).toContain("run.py");
  // Leaving the sheet with staged changes (the catalogue rail's « Skills »): the guard asks first.
  await page
    .getByRole("navigation", { name: "Catalogue", exact: true })
    .getByRole("link", { name: /^Skills/ })
    .click();
  await expect(editor.confirmDialog).toContainText("Modifications non enregistrées");
  await editor.confirmDialog.getByRole("button", { name: "Quitter sans enregistrer" }).click();
  await expect(page).toHaveURL(atPath(addressesOf(browserCtx.org).catalogue("skill")));
  expect((await listFiles(apiClient, id)).map((entry) => entry.path)).toContain("run.py");
  await editor.goto();
  await editor.renameFile("run.py", "main.py");
  await editor.saveButton.click();
  await expect(editor.saveButton).toHaveCount(0);
  expect((await listFiles(apiClient, id)).map((entry) => entry.path)).toContain("main.py");
  expect((await listFiles(apiClient, id)).map((entry) => entry.path)).not.toContain("run.py");
});

test("an in-flight save locks the staged changes and structural actions", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`,
    name = `saving-${Date.now()}`,
    id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  const editor = editorOf(page, browserCtx.org, scope, name);
  await editor.goto();
  await editor.createFile("notes.txt");
  await editor.editFile("notes.txt", "BEFORE");
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let received!: () => void;
  const captured = new Promise<void>((resolve) => {
    received = resolve;
  });
  await page.route("**/api/packages/skills/**", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    received();
    await blocked;
    await route.continue();
  });
  await editor.saveButton.click();
  await captured;
  try {
    // Nothing can be staged under the write in flight: no new file, no second
    // save, no discard, no edit of a file.
    await expect(page.getByRole("button", { name: "Nouveau fichier" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Importer", exact: true })).toBeDisabled();
    await expect(editor.saveButton).toBeDisabled();
    await expect(
      editor.fileRow("notes.txt").getByRole("button", { name: "Renommer" }),
    ).toBeDisabled();
  } finally {
    release();
  }
  await expect(editor.saveButton).toHaveCount(0);
  expect((await listFiles(apiClient, id)).find((entry) => entry.path === "notes.txt")?.inline).toBe(
    "BEFORE",
  );
});

test("a concurrent manifest update refuses repeated saves and preserves the whole local draft", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`,
    name = `conflict-${Date.now()}`,
    id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  const editor = editorOf(page, browserCtx.org, scope, name);
  await editor.goto();
  await editor.createFile("notes.txt");
  await editor.editFile("notes.txt", "MINE");
  const read = await apiClient.get(`/packages/skills/${id}`);
  const before = await read.json();
  const changed = await apiClient.patch(
    `/packages/skills/${id}`,
    { manifest: { ...before.manifest, description: "COLLEAGUE" } },
    { "If-Match": read.headers()["etag"]! },
  );
  expect(changed.status()).toBe(200);
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = page.waitForResponse(
      (response) => response.request().method() === "PATCH" && response.status() === 412,
    );
    await editor.saveButton.click();
    await refused;
    await expect(page.getByText(/Vos changements sont conservés/)).toBeVisible();
    // The staged file and its text are still there, previewed from the draft.
    await editor.fileRow("notes.txt").click();
    await expect(page.locator("#agent-file-preview")).toContainText("MINE");
  }
  expect((await (await apiClient.get(`/packages/skills/${id}`)).json()).manifest.description).toBe(
    "COLLEAGUE",
  );
  expect((await listFiles(apiClient, id)).map((entry) => entry.path)).not.toContain("notes.txt");
});

test("Save draft in the navigation guard uses the same save", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`,
    name = `guard-${Date.now()}`,
    id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  const editor = editorOf(page, browserCtx.org, scope, name);
  await editor.goto();
  await editor.createFile("notes.txt");
  await editor.editFile("notes.txt", "Saved via guard");
  // Leaving the sheet with staged changes (the catalogue rail's « Skills »): the guard asks first.
  await page
    .getByRole("navigation", { name: "Catalogue", exact: true })
    .getByRole("link", { name: /^Skills/ })
    .click();
  await editor.confirmDialog.getByRole("button", { name: "Enregistrer le brouillon" }).click();
  await expect(page).toHaveURL(atPath(addressesOf(browserCtx.org).catalogue("skill")));
  expect((await listFiles(apiClient, id)).find((entry) => entry.path === "notes.txt")?.inline).toBe(
    "Saved via guard",
  );
});

test("required files are protected and new paths reject canonical directory collisions", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`,
    name = `paths-${Date.now()}`,
    id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  await writeElsewhere(apiClient, id, "scripts", "file");
  const editor = editorOf(page, browserCtx.org, scope, name);
  await editor.goto();
  for (const path of ["SKILL.md", "manifest.json"])
    await expect(editor.fileRow(path).getByRole("button")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Nouveau fichier" }).click();
  await editor.dialog.getByLabel("Chemin du fichier").fill("Scripts/run.py");
  await expect(editor.dialog).toBeVisible();
  await expect(editor.dialog.getByRole("button", { name: "Créer", exact: true })).toBeDisabled();
  await expect(editor.dialog.getByLabel("Chemin du fichier")).toHaveAccessibleDescription(
    /chemin/i,
  );
});

test("import refuses collisions without losing local edits; Replace remains explicit", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `upload-${Date.now()}`;
  const id = `${scope}/${name}`;
  await createSkill(apiClient, scope, name);
  await writeElsewhere(apiClient, id, "run.py", "SERVER");
  const editor = editorOf(page, browserCtx.org, scope, name);
  await editor.goto();
  await editor.editFile("run.py", "SERVER LOCAL");
  const preview = page.locator("#agent-file-preview");

  for (const filenames of [
    ["fresh.txt", "run.py"],
    ["fresh.txt", "RUN.py"],
    ["fresh.txt", "fresh.txt"],
  ]) {
    const choosing = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Importer", exact: true }).click();
    await (
      await choosing
    ).setFiles(
      filenames.map((filename) => ({
        name: filename,
        mimeType: "text/plain",
        buffer: Buffer.from("IMPORTED"),
      })),
    );
    await expect(page.getByText(/Pour remplacer un fichier/).first()).toBeVisible();
    await expect(preview).toContainText("SERVER LOCAL");
    await expect(editor.fileRow("fresh.txt")).toHaveCount(0);
    expect((await listFiles(apiClient, id)).find((entry) => entry.path === "run.py")?.inline).toBe(
      "SERVER",
    );
  }

  const choosing = page.waitForEvent("filechooser");
  await editor.fileAction("run.py", "Remplacer");
  await (
    await choosing
  ).setFiles({ name: "replacement.txt", mimeType: "text/plain", buffer: Buffer.from("REPLACED") });
  await expect(preview).toContainText("REPLACED");
  expect((await listFiles(apiClient, id)).find((entry) => entry.path === "run.py")?.inline).toBe(
    "SERVER",
  );
  await editor.saveButton.click();
  await expect(editor.saveButton).toHaveCount(0);
  expect((await listFiles(apiClient, id)).find((entry) => entry.path === "run.py")?.inline).toBe(
    "REPLACED",
  );
});

for (const nonInline of [false, true]) {
  test(`reopening waits for fresh ${nonInline ? "fetched content" : "index"} before seeding Monaco`, async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`,
      name = `cache-${Date.now()}`,
      id = `${scope}/${name}`;
    await createSkill(apiClient, scope, name);
    if (nonInline) await writeElsewhere(apiClient, id, "A.txt", "\n".repeat(1_048_570));
    await writeElsewhere(apiClient, id, "z-notes.txt", "OLD ".repeat(50));
    const indexed = (await listFiles(apiClient, id)).find((entry) => entry.path === "z-notes.txt")!;
    expect(indexed.inline === undefined).toBe(nonInline);
    const editor = editorOf(page, browserCtx.org, scope, name);
    await editor.goto();
    await editor.editFile("z-notes.txt", "NEW ".repeat(50));
    await editor.saveButton.click();
    await expect(editor.saveButton).toHaveCount(0);
    // Reopened in the same SPA session, which is the whole point: the editor
    // must wait for a fresh index (and, for a file the index does not inline,
    // fresh content) instead of seeding Monaco from what the save left cached.
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/packages/**/files**", async (route) => {
      await blocked;
      await route.continue().catch(() => {});
    });
    await editor.fileAction("z-notes.txt", "Modifier");
    const dialog = page.getByRole("dialog", { name: "Modifier z-notes.txt" });
    const lines = dialog.locator(".monaco-editor .view-lines");
    try {
      // Waiting may show a loading state or an empty editor; it never shows the old text.
      await expect(dialog).toBeVisible();
      await expect(dialog).not.toContainText("OLD");
    } finally {
      release();
    }
    await expect(lines).toContainText("NEW");
    await expect(lines).not.toContainText("OLD");
  });
}

// A skill or an integration is created from a short dialog (name, id, description, plus the
// integration's server URL); its files are authored on the saved package.
const creations = {
  skills: { menuItem: "Nouveau skill", dialog: "Nouveau skill", submit: "Créer le skill" },
  integrations: {
    menuItem: "Nouvelle intégration",
    dialog: "Nouvelle intégration",
    submit: "Créer l'intégration",
  },
} as const;

for (const type of ["skills", "integrations"] as const) {
  test(`${type}: the creation dialog keeps what was typed after a failed create, then files are authored on the saved package`, async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const { menuItem, dialog: dialogName, submit } = creations[type];
    const scope = `@${browserCtx.org.orgSlug}`;
    const name = `new-files-${Date.now()}`;
    const id = `${scope}/${name}`;
    const description = "Created from its dialog";
    const at = addressesOf(browserCtx.org);
    await page.goto(at.studio(packageListRest(KIND[type]!)));
    await page.getByRole("button", { name: "Actions", exact: true }).click();
    await page.getByRole("menuitem", { name: menuItem }).click();
    await page.getByRole("button", { name: /Créer manuellement/ }).click();
    const dialog = page.getByRole("dialog", { name: dialogName });
    await dialog.getByLabel("Nom d'affichage").fill(name);
    await expect(dialog.getByLabel("Identifiant (slug)")).toHaveValue(name);
    await dialog.getByLabel("Description").fill(description);
    if (type === "integrations")
      await dialog.getByLabel("URL du serveur distant").fill("https://example.com/mcp");

    const writes: Record<string, unknown>[] = [];
    await page.route(`**/api/packages/${type}`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      writes.push(route.request().postDataJSON());
      if (writes.length === 1)
        return route.fulfill({
          status: 400,
          contentType: "application/problem+json",
          body: JSON.stringify({
            type: "about:blank",
            title: "Invalid Request",
            status: 400,
            code: "invalid_request",
            detail: "Retry creation",
          }),
        });
      await route.continue();
    });
    const create = dialog.getByRole("button", { name: submit, exact: true });
    await create.click();
    await expect(dialog.getByText("Retry creation")).toBeVisible();
    expect((await apiClient.get(`/packages/${id}/files`)).status()).toBe(404);
    await expect(dialog.getByLabel("Description")).toHaveValue(description);
    await create.click();
    // A new skill opens on its sheet's « Fichiers », a new integration on its Studio page.
    await expect(page).toHaveURL(
      type === "skills"
        ? atPath(at.packageSheet(id))
        : atPath(at.studio(packageRest(KIND[type]!, id))),
    );
    if (type === "skills") await expect(page).toHaveURL(/#files$/);
    expect(writes).toHaveLength(2);
    expect(writes[1]).toEqual(writes[0]);
    expect(writes[1]).toMatchObject({ manifest: { name: id, description } });
    if (type === "skills")
      expect(writes[1]?.content).toBe(
        `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n`,
      );

    // The saved package's files are authored where every package's are: its sheet's « Fichiers ».
    const editor = editorOf(page, browserCtx.org, scope, name);
    await editor.goto();
    await editor.createFile("notes.md");
    await editor.editFile("notes.md", "Local notes");
    await editor.renameFile("notes.md", "README.md");
    await editor.saveButton.click();
    await expect(editor.saveButton).toHaveCount(0);
    const files = await listFiles(apiClient, id);
    expect(files.find((file) => file.path === "README.md")?.inline).toBe("Local notes");
    expect(files.map((file) => file.path)).not.toContain("notes.md");
  });
}

// An agent is created from a short dialog (name, id, description, prompt); its files are
// authored on the saved agent, the first one being `prompt.md`.
test("agents: the creation dialog keeps what was typed after a failed create", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `new-agent-${Date.now()}`;
  const id = `${scope}/${name}`;
  const instructions = "Agent instructions.";
  const at = addressesOf(browserCtx.org);
  await page.goto(at.studio("agents"));
  await page.getByRole("button", { name: "Actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Nouvel agent" }).click();
  await page.getByRole("button", { name: /Créer manuellement/ }).click();
  const dialog = page.getByRole("dialog", { name: "Nouvel agent" });
  await dialog.getByLabel("Nom d'affichage").fill(name);
  await expect(dialog.getByLabel("Identifiant (slug)")).toHaveValue(name);
  await dialog.getByLabel("Description").fill("Created from its dialog");
  await dialog.getByLabel("Prompt").fill(instructions);

  const writes: Record<string, unknown>[] = [];
  await page.route("**/api/packages/agents", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length === 1)
      return route.fulfill({
        status: 400,
        contentType: "application/problem+json",
        body: JSON.stringify({
          type: "about:blank",
          title: "Invalid Request",
          status: 400,
          code: "invalid_request",
          detail: "Retry creation",
        }),
      });
    await route.continue();
  });
  const create = dialog.getByRole("button", { name: "Créer l'agent", exact: true });
  await create.click();
  await expect(dialog.getByText("Retry creation")).toBeVisible();
  expect((await apiClient.get(`/packages/${id}/files`)).status()).toBe(404);
  await expect(dialog.getByLabel("Prompt")).toHaveValue(instructions);
  await create.click();
  // A new agent opens on its sheet's « Définition ».
  await expect(page).toHaveURL(atPath(at.packageSheet(id)));
  await expect(page).toHaveURL(/#definition$/);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[1]?.content).toBe(instructions);
  const files = await listFiles(apiClient, id);
  expect(files.find((file) => file.path === "prompt.md")?.inline).toBe(instructions);
});

test("a skill home author edits files while browsing a read-only placement", async ({
  request,
  browser,
  browserCtx,
  orgOnlyClient,
  apiClient,
}) => {
  const { orgId, orgSlug, defaultSpaceId: homeId } = browserCtx.org;
  const scope = `@${orgSlug}`;
  const name = `home-skill-${Date.now()}`;
  const id = `${scope}/${name}`;
  const destination = await createSpace(orgOnlyClient, "Read-only destination");
  const destinationId = destination.id;
  await createSkill(apiClient, scope, name);
  expect(
    (await apiClient.post(`/spaces/${destinationId}/packages`, { packageId: id })).status(),
  ).toBe(201);
  const author = await registerUser(request);
  const invitation = await orgOnlyClient.post(`/orgs/${orgId}/members`, {
    email: author.email,
    role: "guest",
    space_assignments: [
      { spaceId: homeId, preset_role: "builder" },
      { spaceId: destinationId, preset_role: "viewer" },
    ],
  });
  expect(invitation.status()).toBe(201);
  expect(
    (
      await request.post(`/invite/${(await invitation.json()).token}/accept`, {
        headers: { Cookie: author.cookie, Origin: E2E_BASE_URL },
      })
    ).status(),
  ).toBe(200);
  const context = await createAuthedContext(browser, author);
  try {
    const page = await context.newPage();
    // A placement the author only reads elsewhere: the sheet edits the package in its home.
    const editor = editorOf(page, browserCtx.org, scope, name);
    await editor.goto();
    await editor.createFile("notes.txt");
    await editor.editFile("notes.txt", "Written by the home author");
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().includes(`/packages/skills/${id}`),
    );
    await editor.saveButton.click();
    expect((await saved).status()).toBe(200);
    expect(
      (await listFiles(apiClient, id)).find((entry) => entry.path === "notes.txt")?.inline,
    ).toBe("Written by the home author");
  } finally {
    await context.close();
  }
});
