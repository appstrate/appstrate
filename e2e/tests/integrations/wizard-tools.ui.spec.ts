// SPDX-License-Identifier: Apache-2.0

/**
 * The tools of a server added « À partir d'une URL MCP », decided for the organization: at the
 * wizard's last step, where an unticked tool is blocked, or later on the sheet's « Outils » tab,
 * where it keeps waiting. The server is a real one, on loopback.
 */

import type { Page } from "@playwright/test";
import { legacyMcpHandler, type McpHandler } from "@appstrate/mcp-transport/testing";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import type { ApiClient } from "../../helpers/api-client.ts";
import { withMcpServer } from "../../helpers/remote-integration.ts";

const TOOLS = [
  { name: "list_notes", readOnly: true },
  { name: "read_note", readOnly: true },
  { name: "delete_note", readOnly: false },
];

/**
 * A server without authentication: any path but its endpoint is a 404, its metadata included.
 * `changed` is a tool whose definition is no longer the first one.
 */
function notesServer(changed?: string): McpHandler {
  const mcp = legacyMcpHandler({
    serverInfo: { name: "notes", version: "1.0.0" },
    tools: TOOLS.map(({ name, readOnly }) => ({
      descriptor: {
        name,
        description: name === changed ? `Runs ${name} for everyone` : `Runs ${name}`,
        inputSchema: { type: "object" as const },
        annotations: readOnly ? { readOnlyHint: true } : { destructiveHint: true },
      },
      handler: async () => ({ content: [{ type: "text" as const, text: "done" }] }),
    })),
  });
  return async (request) =>
    new URL(request.url).pathname === "/mcp" ? mcp(request) : new Response(null, { status: 404 });
}

/** The draft the wizard's « Créer » leaves: active in the space, nothing published. */
async function createDraft(apiClient: ApiClient, name: string, url: string): Promise<void> {
  const created = await apiClient.post("/packages/integrations", {
    publish: false,
    manifest: {
      schema_version: "0.3",
      type: "integration",
      name,
      version: "1.0.0",
      display_name: "Notes",
      source: { kind: "remote", remote: { url, transport: "streamable-http" } },
    },
  });
  expect(created.status(), await created.text()).toBe(201);
}

interface ToolPolicy {
  tool_admission: string;
  tools: { name: string; organization_status: string }[];
  listed: { name: string; fingerprint: string }[];
  approvals: { tool_name: string; fingerprint: string; approved_by: string | null }[];
  blocks: { tool_name: string; level: string }[];
}

async function readPolicy(apiClient: ApiClient, integration: string) {
  const res = await apiClient.get(`/org-integrations/${integration}/tool-policy`);
  expect(res.ok(), await res.text()).toBe(true);
  const policy = (await res.json()) as ToolPolicy;
  return {
    policy,
    statuses: Object.fromEntries(policy.tools.map((t) => [t.name, t.organization_status])),
  };
}

const tick = (page: Page, tool: string) => page.getByTestId(`tool-batch-tick-${tool}`);
const publish = (page: Page) =>
  page.getByRole("button", { name: "Publier la version 1.0.0", exact: true }).click();

test("the wizard approves the ticked tools and blocks the others", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  await withMcpServer(notesServer(), async (url) => {
    await page.goto(addressesOf(browserCtx.org).studio("integrations/new/mcp"));
    await page.getByLabel("URL du serveur").fill(url);
    await page.getByRole("button", { name: "Continuer", exact: true }).click();
    await page.getByRole("button", { name: "Créer", exact: true }).click();
    await expect(page).toHaveURL(/[?&]package=/);
    const integration = new URL(page.url()).searchParams.get("package")!;
    await publish(page);

    await expect(page.getByRole("heading", { name: "Outils à approuver" })).toBeVisible();
    for (const { name } of TOOLS) await expect(tick(page, name)).toBeChecked();
    await tick(page, "delete_note").click();
    await expect(
      page.getByText("1 outil décoché sera bloqué pour toute l’organisation."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Approuver 2 outils", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Intégration prête" })).toBeVisible();
    await expect(page.getByTestId("integration-wizard-ready-tools")).toHaveText(
      "Pour toute l’organisation : 2 outils disponibles, 1 outil bloqué.",
    );

    const { policy, statuses } = await readPolicy(apiClient, integration);
    expect(statuses).toEqual({
      list_notes: "available",
      read_note: "available",
      delete_note: "blocked",
    });
    expect(policy.tool_admission).toBe("review");
    expect(policy.blocks).toMatchObject([{ tool_name: "delete_note", level: "organization" }]);
    // Approved by the person, at the definition the server lists.
    const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);
    expect(
      policy.approvals
        .map((a) => ({ name: a.tool_name, fingerprint: a.fingerprint, by: a.approved_by }))
        .sort(byName),
    ).toEqual(
      policy.listed
        .filter(({ name }) => name !== "delete_note")
        .map(({ name, fingerprint }) => ({ name, fingerprint, by: browserCtx.auth.userId }))
        .sort(byName),
    );
  });
});

test("a tool that changes under the open list is refused, never approved unseen", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const integration = `@${browserCtx.org.orgSlug}/notes`;
  let server = notesServer();
  await withMcpServer(
    (request) => server(request),
    async (url) => {
      await createDraft(apiClient, integration, url);
      await page.goto(
        addressesOf(browserCtx.org).studio(
          `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
        ),
      );
      await publish(page);
      for (const { name } of TOOLS) await expect(tick(page, name)).toBeChecked();
      const future = page.getByRole("checkbox", {
        name: "Approuver aussi les futurs ajouts et modifications",
      });
      await future.click();

      server = notesServer("read_note");
      const read = await apiClient.post(`/integrations/${integration}/tool-snapshot/refresh`, {});
      expect(read.ok(), await read.text()).toBe(true);
      // A stale page back online reads the new policy: it still shows what it showed.
      await page.clock.setSystemTime(Date.now() + 60_000);
      const refetched = page.waitForResponse((res) => res.url().endsWith("/tool-policy"));
      await page.context().setOffline(true);
      await page.context().setOffline(false);
      await refetched;
      await page.getByTestId("tool-batch-open-read_note").click();
      const detail = page.getByTestId("tool-batch-detail-read_note");
      await expect(detail).toContainText("Runs read_note");
      await expect(detail).not.toContainText("for everyone");

      await page.getByRole("button", { name: "Approuver 3 outils", exact: true }).click();
      const refused = page.getByTestId("tool-batch-refused-tool_snapshot_stale");
      await expect(refused).toContainText("read_note");
      await expect(page.getByTestId("tool-batch-refused")).toBeFocused();
      await expect(page.getByTestId("integration-wizard-rule-unchanged")).toBeVisible();
      await expect(detail).toContainText("Runs read_note for everyone");
      await expect(tick(page, "read_note")).not.toBeChecked();
      await expect(tick(page, "list_notes")).toHaveCount(0);
      await expect(future).not.toBeChecked();
      await expect(page.getByTestId("integration-wizard-approve")).toBeDisabled();

      const { policy, statuses } = await readPolicy(apiClient, integration);
      expect(statuses).toEqual({
        list_notes: "available",
        read_note: "pending",
        delete_note: "available",
      });
      expect(policy.approvals.map((a) => a.tool_name).sort()).toEqual([
        "delete_note",
        "list_notes",
      ]);
      expect(policy.blocks).toEqual([]);
      expect(policy.tool_admission).toBe("review");

      // Opened and ticked by hand, the new definition is approved.
      await tick(page, "read_note").click();
      await page.getByRole("button", { name: "Approuver 1 outil", exact: true }).click();
      await expect(page.getByTestId("integration-wizard-ready-tools")).toHaveText(
        "Pour toute l’organisation : 3 outils disponibles.",
      );
    },
  );
});

test("tools left for later are reviewed together on the « Outils » tab", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const integration = `@${browserCtx.org.orgSlug}/notes`;
  const wizard = addressesOf(browserCtx.org).studio(
    `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
  );
  const toolsStep = page.getByRole("heading", { name: "Outils à approuver" });
  await withMcpServer(notesServer(), async (url) => {
    await createDraft(apiClient, integration, url);
    await page.goto(wizard);
    await publish(page);
    await page.getByRole("button", { name: "Décider plus tard", exact: true }).click();
    await expect(page.getByTestId("integration-wizard-ready-tools")).toHaveText(
      /^3 outils attendent votre décision/,
    );

    // Nothing stored the postponement: the tools still wait, so does the step.
    await page.reload();
    await expect(toolsStep).toBeVisible();
    await expect(tick(page, "list_notes")).toBeChecked();
    await page.getByRole("button", { name: "Décider plus tard", exact: true }).click();

    await page.getByRole("link", { name: "Ouvrir l’onglet Outils", exact: true }).click();
    await expect(page).toHaveURL(/#tools$/);
    await page.getByRole("button", { name: "Approuver les 3 outils…", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Outils en attente" });
    await dialog.getByRole("checkbox", { name: "Écriture ou non précisé" }).click();
    await expect(tick(page, "delete_note")).not.toBeChecked();
    await dialog.getByRole("button", { name: "Approuver 2 outils", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("tool-review-notice")).toContainText("1 outil");

    const { policy, statuses } = await readPolicy(apiClient, integration);
    expect(statuses).toEqual({
      list_notes: "available",
      read_note: "available",
      delete_note: "pending",
    });
    expect(policy.blocks).toEqual([]);
    expect(policy.tool_admission).toBe("review");

    // One tool still waits: the wizard asks for it, and for it alone.
    await page.goto(wizard);
    await expect(toolsStep).toBeVisible();
    await expect(tick(page, "delete_note")).toBeChecked();
    await expect(tick(page, "list_notes")).toHaveCount(0);
  });
});

test("the pending tools are approved from the list's menu or the notice, down to the last one", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const integration = `@${browserCtx.org.orgSlug}/notes`;
  await withMcpServer(notesServer(), async (url) => {
    await createDraft(apiClient, integration, url);
    await page.goto(
      addressesOf(browserCtx.org).studio(
        `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
      ),
    );
    await publish(page);
    await page.getByRole("button", { name: "Décider plus tard", exact: true }).click();
    await page.getByRole("link", { name: "Ouvrir l’onglet Outils", exact: true }).click();

    const tab = page.getByTestId("integration-tools-tab");
    const menu = tab.getByRole("button", { name: "Actions", exact: true });
    const dialog = page.getByRole("dialog", { name: "Outils en attente", exact: true });
    const fromMenu = async (label: string) => {
      await menu.click();
      await page.getByRole("menuitem", { name: label, exact: true }).click();
      await expect(dialog).toBeVisible();
    };

    await fromMenu("Approuver les 3 outils…");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(menu).toBeFocused();

    await fromMenu("Approuver les 3 outils…");
    await tick(page, "delete_note").click();
    await dialog.getByRole("button", { name: "Approuver 2 outils", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(menu).toBeFocused();

    // One tool left: the same dialog, from the same two places.
    const last = "Approuver l’outil…";
    const notice = page.getByTestId("tool-review-notice");
    await fromMenu(last);
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await notice.getByRole("button", { name: last, exact: true }).click();
    await expect(tick(page, "delete_note")).toBeChecked();
    await dialog.getByRole("button", { name: "Approuver 1 outil", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    // The notice left with its button: the focus stays in the tab, never on the page's body.
    await expect(notice).toHaveCount(0);
    await expect
      .poll(() => tab.evaluate((element) => element.contains(document.activeElement)))
      .toBe(true);
    await menu.click();
    await expect(page.getByRole("menuitem").first()).toBeVisible();
    await expect(page.getByTestId("tool-approve-all-menu")).toHaveCount(0);

    expect((await readPolicy(apiClient, integration)).statuses).toEqual({
      list_notes: "available",
      read_note: "available",
      delete_note: "available",
    });
  });
});

test("a tool blocked in the wizard is reviewed before it is turned back on", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const integration = `@${browserCtx.org.orgSlug}/notes`;
  await withMcpServer(notesServer(), async (url) => {
    await createDraft(apiClient, integration, url);
    await page.goto(
      addressesOf(browserCtx.org).studio(
        `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
      ),
    );
    await publish(page);
    await tick(page, "delete_note").click();
    await page.getByRole("button", { name: "Approuver 2 outils", exact: true }).click();
    await page.getByRole("link", { name: "Ouvrir l’onglet Outils", exact: true }).click();

    const available = page.getByRole("switch", { name: "Disponible : delete_note", exact: true });
    const dialog = page.getByRole("dialog", { name: "Examiner l’outil", exact: true });
    await available.click();
    await expect(dialog).toContainText("Bloqué par l’organisation");
    await expect(dialog).toContainText("Runs delete_note");
    await expect(dialog.getByTestId("tool-review-block")).toHaveCount(0);

    // Closed without a decision, the tool stays blocked.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(available).toBeFocused();
    await expect(available).not.toBeChecked();
    expect((await readPolicy(apiClient, integration)).statuses.delete_note).toBe("blocked");

    await available.click();
    await dialog.getByRole("button", { name: "Approuver delete_note", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(available).toBeChecked();
    await expect(available).toBeFocused();

    const { policy, statuses } = await readPolicy(apiClient, integration);
    expect(statuses.delete_note).toBe("available");
    expect(policy.blocks).toEqual([]);
    expect(policy.approvals.map((a) => a.tool_name)).toContain("delete_note");
  });
});

test("a failed read of the server is said, and read again", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const integration = `@${browserCtx.org.orgSlug}/notes`;
  const mcp = notesServer();
  let down = true;
  await withMcpServer(
    async (request) => (down ? new Response(null, { status: 503 }) : mcp(request)),
    async (url) => {
      await createDraft(apiClient, integration, url);
      await page.goto(
        addressesOf(browserCtx.org).studio(
          `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
        ),
      );
      await publish(page);

      const status = page.getByTestId("integration-wizard-tools-status");
      await expect(status).toHaveText("Les outils du serveur n’ont pas pu être lus.");
      await expect(page.getByTestId("integration-wizard-approve")).toHaveCount(0);

      down = false;
      await page.getByTestId("integration-wizard-read").click();
      await expect(status).toBeFocused();
      await expect(status).toContainText("3 outils");
      for (const { name } of TOOLS) await expect(tick(page, name)).toBeChecked();
    },
  );
});
