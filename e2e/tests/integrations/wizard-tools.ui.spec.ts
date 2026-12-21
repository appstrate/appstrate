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

/** A server without authentication: any path but its endpoint is a 404, its metadata included. */
function notesServer(): McpHandler {
  const mcp = legacyMcpHandler({
    serverInfo: { name: "notes", version: "1.0.0" },
    tools: TOOLS.map(({ name, readOnly }) => ({
      descriptor: {
        name,
        description: `Runs ${name}`,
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

    await expect(page.getByRole("heading", { name: "Outils autorisés" })).toBeVisible();
    for (const { name } of TOOLS) await expect(tick(page, name)).toBeChecked();
    await tick(page, "delete_note").click();
    await expect(
      page.getByText("1 outil décoché sera bloqué pour toute l’organisation."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Autoriser les 2 outils", exact: true }).click();

    await expect(page.getByRole("heading", { name: "Intégration prête" })).toBeVisible();
    await expect(page.getByTestId("integration-wizard-ready-tools")).toHaveText(
      "Pour toute l’organisation : 2 outils autorisés, 1 outil bloqué.",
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

test("tools left for later are reviewed together on the « Outils » tab", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const integration = `@${browserCtx.org.orgSlug}/notes`;
  const wizard = addressesOf(browserCtx.org).studio(
    `integrations/new/mcp?package=${encodeURIComponent(integration)}`,
  );
  const toolsStep = page.getByRole("heading", { name: "Outils autorisés" });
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
    await page.getByRole("button", { name: "Tout examiner", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Examiner les outils en attente" });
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
      await expect(page.getByTestId("integration-wizard-allow")).toHaveCount(0);

      down = false;
      await page.getByTestId("integration-wizard-read").click();
      await expect(status).toContainText("3 outils");
      for (const { name } of TOOLS) await expect(tick(page, name)).toBeChecked();
    },
  );
});
