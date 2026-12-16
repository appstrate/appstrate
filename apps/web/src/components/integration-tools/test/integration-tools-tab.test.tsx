// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { IntegrationManifestView } from "@appstrate/shared-types";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ToolPolicy } from "../../../lib/integration-tool-policy.ts";
import type { ToolSnapshot } from "../../../lib/integration-tool-snapshot.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { renderInOrganization } = await import("../../../test/render.tsx");
const { IntegrationToolsTab } = await import("../integration-tools-tab.tsx");

await i18nReady;

type PolicyTool = ToolPolicy["tools"][number];
const tool = (name: string, part: Partial<PolicyTool> = {}): PolicyTool => ({
  name,
  description: `Tool ${name}`,
  status: "available",
  organization_status: "available",
  origin: "declared",
  modified: false,
  approval: null,
  block: null,
  ...part,
});

const POLICY: ToolPolicy = {
  tool_admission: "review",
  listed: [],
  approvals: [],
  blocks: [],
  tools: [
    tool("list_notes"),
    tool("create_note", { status: "pending", organization_status: "pending", origin: "listed" }),
  ],
};

const manifest = (auths: Record<string, unknown>) =>
  ({ auths }) as unknown as IntegrationManifestView;

const SNAPSHOT = {
  summary: {
    connection_id: null,
    listed_at: "2026-12-15T10:00:00.000Z",
    truncated: false,
    added: 1,
    missing: 0,
    modified: 0,
  },
  connectionLabel: null,
  refreshBlock: "unpublished",
} as const;

const tab = ({
  decides,
  oauth,
  policy = POLICY,
  snapshot = SNAPSHOT,
  forkable = false,
  edit,
}: {
  decides: boolean;
  oauth: boolean;
  policy?: ToolPolicy;
  snapshot?: ToolSnapshot;
  forkable?: boolean;
  edit?: Record<string, unknown>;
}) =>
  renderInOrganization(
    <IntegrationToolsTab
      packageId="@acme/notes"
      detail={{
        manifest: manifest(oauth ? { oauth: { type: "oauth2" } } : {}),
        allow_undeclared_tools: false,
      }}
      policy={policy}
      remote
      snapshot={snapshot}
      decides={decides}
      forkable={forkable}
      edit={edit && { manifest: edit, onChange: () => {} }}
    />,
  );

/** The draft: an OAuth auth, `list_notes` declared with a scope, `draft_only` declared bare. */
const DRAFT = {
  auths: { oauth: { type: "oauth2" } },
  tools_policy: {
    list_notes: { required_scopes: { oauth: ["notes.read"] } },
    draft_only: {},
  },
};
const menuOf = (name: string) => `aria-label="Actions pour ${name}"`;

describe("IntegrationToolsTab", () => {
  it("tells whoever decides that agents wait for their decision", () => {
    const html = tab({ decides: true, oauth: false });
    expect(html).toContain("avant votre décision");
    expect(html).not.toContain("avant la décision de l’organisation");
  });

  it("tells a reader who does not decide that agents wait for the organization", () => {
    const html = tab({ decides: false, oauth: false });
    expect(html).toContain("avant la décision de l’organisation");
    expect(html).not.toContain("avant votre décision");
  });

  it("states the listing, a truncated one with its warning, and why it cannot be read again", () => {
    const html = tab({
      decides: true,
      oauth: false,
      snapshot: { ...SNAPSHOT, summary: { ...SNAPSHOT.summary, truncated: true } },
    });
    expect(html).toContain("2 outils listés par le serveur");
    expect(html).toContain('data-testid="integration-tool-snapshot-truncated"');
    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*data-testid="integration-tool-snapshot-refresh"/,
    );
    expect(html).toContain("Publiez une version de l’intégration pour pouvoir lire le serveur.");
  });

  it("shows scopes only for an integration with an OAuth auth", () => {
    const plain = tab({ decides: true, oauth: false });
    expect(plain).not.toContain("Scopes requis");
    expect(plain).not.toContain('data-testid="tool-requested-scopes"');
    const oauth = tab({ decides: true, oauth: true });
    expect(oauth).toContain("Scopes requis");
    expect(oauth).toContain('data-testid="tool-requested-scopes"');
  });

  it("lets the draft's writer declare and edit scopes: the draft's tools, its toolbar menu, its wildcard", () => {
    const html = tab({ decides: true, oauth: true, edit: DRAFT });
    expect(html).toContain('data-testid="integration-tools-draft-note"');
    expect(html).toContain('data-testid="integration-editor-allow-undeclared-tools"');
    // A tool only the draft declares, scopes the draft gives, a callable tool it gives none.
    expect(html).toMatch(/data-testid="tool-status-draft_only"[^>]*>Brouillon</);
    expect(html).toContain("notes.read");
    expect(html).toContain('aria-label="Déclarer les scopes de draft_only"');
    // Every row offers its scopes to edit; the toolbar keeps « Ajouter » and « Déclarer tous ».
    for (const name of ["list_notes", "create_note", "draft_only"]) {
      expect(html).toContain(menuOf(name));
    }
    expect(html).toContain("data-page-actions-trigger");
  });

  it("gives a reader of someone else's package the scopes to ask for, without editing them", () => {
    const html = tab({ decides: true, oauth: true, forkable: true });
    expect(html).toContain('data-testid="integration-tools-without-permission"');
    expect(html).toContain("Leurs scopes se déclarent dans le package");
    expect(html).not.toContain("integration-tools-without-permission-edit-");
    expect(html).not.toContain('data-testid="integration-tools-draft-note"');
  });
});
