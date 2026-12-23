// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, spyOn } from "bun:test";
import type { IntegrationManifestView } from "@appstrate/shared-types";
import { installThemeEnv } from "../../../test/theme-env.ts";
import type { ToolPolicy } from "../../../lib/integration-tool-policy.ts";
import type { MenuAction } from "../../../lib/menu-action.ts";
import { toolSnapshot, type ToolSnapshot } from "../../../lib/integration-tool-snapshot.ts";

installThemeEnv();

const { i18nReady } = await import("../../../i18n.ts");
const { client } = await import("../../../api/client.ts");
const { renderInOrganization } = await import("../../../test/render.tsx");
const { findElement } = await import("../../../test/testid-walker.tsx");
const { IntegrationToolsTab } = await import("../integration-tools-tab.tsx");

await i18nReady;

type ToolTable = (typeof import("../tool-table.tsx"))["ToolTable"];
type PolicyTool = ToolPolicy["tools"][number];
const tool = (name: string, part: Partial<PolicyTool> = {}): PolicyTool => ({
  name,
  description: `Tool ${name}`,
  status: "available",
  organization_status: "available",
  unblocked_status: "available",
  admitted_by_auto: false,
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
  readWithoutConnection: false,
  refreshWithoutConnection: false,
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

  it("speaks of one waiting tool in the singular, of several in the plural", () => {
    const several = {
      ...POLICY,
      tools: ["a", "b"].map((name) =>
        tool(name, { status: "pending", organization_status: "pending", origin: "listed" }),
      ),
    };
    for (const decides of [true, false]) {
      expect(tab({ decides, oauth: false })).toContain(
        "1 nouveau. Aucun agent ne peut appeler la définition en attente",
      );
      expect(tab({ decides, oauth: false, policy: several })).toContain(
        "2 nouveaux. Aucun agent ne peut appeler les définitions en attente",
      );
    }
  });

  describe("turning a blocked tool back on", () => {
    type Row = Parameters<ToolTable>[0]["rows"][number];
    /** The item under review once the switch of the blocked `search` is turned on. */
    const turnedOn = (unblocked_status: PolicyTool["unblocked_status"]) => {
      const block = {
        blocked_by: "u_1",
        blocked_at: "2026-12-02T00:00:00.000Z",
        level: "organization",
      } as const;
      const policy: ToolPolicy = {
        ...POLICY,
        listed: [{ name: "search", fingerprint: "fp", definition: { name: "search" } }],
        tools: [
          tool("search", {
            status: "blocked",
            organization_status: "blocked",
            unblocked_status,
            block,
          }),
        ],
      };
      let turned = false;
      let reviewed: unknown;
      function Probe() {
        const tree = IntegrationToolsTab({
          packageId: "@acme/notes",
          detail: { manifest: manifest({}), allow_undeclared_tools: false },
          policy,
          remote: true,
          decides: true,
          forkable: false,
        });
        const table = findElement<{ rows: Row[]; onToggle: (row: Row, on: boolean) => void }>(
          tree,
          (element) => "onToggle" in element.props,
        )!.props;
        if (!turned) {
          turned = true;
          table.onToggle(table.rows[0]!, true);
        }
        reviewed = findElement(tree, (element) => "writes" in element.props)?.props.item;
        return null;
      }
      renderInOrganization(<Probe />);
      return reviewed;
    };

    it("reviews a tool nobody approved, and unblocks one that is available without it", async () => {
      const unblock = spyOn(client, "DELETE").mockImplementation((async () => ({
        response: new Response(),
      })) as never);
      try {
        expect(turnedOn("pending")).toMatchObject({ name: "search", fingerprint: "fp" });
        await Bun.sleep(0);
        expect(unblock).not.toHaveBeenCalled();
        expect(turnedOn("available")).toBeUndefined();
        await Bun.sleep(0);
        expect(unblock).toHaveBeenCalledTimes(1);
      } finally {
        unblock.mockRestore();
      }
    });
  });

  it("confirms the rule that approves everything with the tools the server says it admits", () => {
    /** The tools the confirmation names once « Tout approuver » is picked; `null`: none asked. */
    const confirmed = (admitted_by_auto: boolean): string | null => {
      const policy = { ...POLICY, tools: [tool("a", { admitted_by_auto }), tool("b")] };
      let changed = false;
      let shown: string | null = null;
      function Probe() {
        const tree = IntegrationToolsTab({
          packageId: "@acme/notes",
          detail: { manifest: manifest({}), allow_undeclared_tools: false },
          policy,
          remote: true,
          decides: true,
          forkable: false,
        });
        if (!changed) {
          changed = true;
          findElement<{ onChange: (rule: string) => void }>(
            tree,
            ({ props }) => props.value === "review" && "onChange" in props,
          )!.props.onChange("auto");
        }
        const list = findElement<{ children: { key: string }[] }>(
          tree,
          ({ props }) => props["data-testid"] === "tool-rule-admitted",
        );
        shown = list ? list.props.children.map((item) => item.key).join() : null;
        return null;
      }
      const put = spyOn(client, "PUT").mockImplementation((async () => ({
        response: new Response(),
      })) as never);
      try {
        renderInOrganization(<Probe />);
      } finally {
        put.mockRestore();
      }
      return shown;
    };
    expect(confirmed(true)).toBe("a");
    expect(confirmed(false)).toBeNull();
  });

  describe("approving every pending tool at once", () => {
    const pendingTools = (listed: string[], unlisted: string[] = []): ToolPolicy => ({
      ...POLICY,
      listed: listed.map((name) => ({
        name,
        fingerprint: `fp-${name}`,
        definition: { name },
        connection_ids: [],
        listed_at: SNAPSHOT.summary.listed_at,
      })),
      tools: [...listed, ...unlisted].map((name) =>
        tool(name, { status: "pending", organization_status: "pending", origin: "listed" }),
      ),
    });
    /** The notice's button and the list's « Actions » entries, as the reader is offered them. */
    const offered = (
      policy: ToolPolicy,
      { decides, edit }: { decides: boolean; edit?: Record<string, unknown> },
    ) => {
      let tree: unknown;
      function Probe() {
        tree = IntegrationToolsTab({
          packageId: "@acme/notes",
          detail: { manifest: manifest({}), allow_undeclared_tools: false },
          policy,
          remote: true,
          decides,
          forkable: false,
          edit: edit && { manifest: edit, onChange: () => {} },
        });
        return null;
      }
      renderInOrganization(<Probe />);
      const toolbar = findElement<{ actions: unknown }>(tree, ({ props }) => "onReset" in props)!;
      const menu = findElement<{ actions: MenuAction[] }>(
        toolbar.props.actions,
        ({ props }) => "actions" in props,
      );
      const html = tab({ decides, oauth: false, policy, edit });
      return {
        notice: /data-testid="tool-approve-all"[^>]*>([^<]*)</.exec(html)?.[1] ?? null,
        // `null`: no menu at all, rather than an empty one.
        menu:
          menu?.props.actions.filter((action) => !action.hidden).map((action) => action.label) ??
          null,
      };
    };
    const ONE = "Approuver l’outil…";
    const ADD = "Ajouter une politique d’outil";
    const DECLARE = "Déclarer tous les outils listés";

    it("is offered on the notice and in the list's menu, from one tool", () => {
      const decider = { decides: true };
      expect(offered(pendingTools(["a"]), decider)).toEqual({ notice: ONE, menu: [ONE] });
      const two = "Approuver les 2 outils…";
      expect(offered(pendingTools(["a", "b"]), decider)).toEqual({ notice: two, menu: [two] });
    });

    it("counts the tools that can be approved, and is not offered when none can", () => {
      const decider = { decides: true };
      expect(offered(pendingTools(["a"], ["b"]), decider)).toEqual({ notice: ONE, menu: [ONE] });
      expect(offered(pendingTools([], ["a", "b"]), decider)).toEqual({ notice: null, menu: null });
    });

    it("comes before the draft's own actions, for a writer who decides", () => {
      const both = offered(pendingTools(["a"]), { decides: true, edit: DRAFT });
      expect(both).toEqual({ notice: ONE, menu: [ONE, ADD, DECLARE] });
    });

    it("is not offered to who does not decide: a writer keeps the draft's actions, a reader has no menu", () => {
      const writer = offered(pendingTools(["a"]), { decides: false, edit: DRAFT });
      expect(writer).toEqual({ notice: null, menu: [ADD, DECLARE] });
      const reader = offered(pendingTools(["a"]), { decides: false });
      expect(reader).toEqual({ notice: null, menu: null });
    });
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

  it("lets the draft's writer declare and edit scopes: the draft's tools and its toolbar menu", () => {
    const html = tab({ decides: true, oauth: true, edit: DRAFT });
    expect(html).toContain('data-testid="integration-tools-draft-note"');
    expect(html).not.toContain("allow-undeclared-tools");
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

  describe("a server read without a connection", () => {
    const CONNECTION = "11111111-1111-4111-8111-111111111111";
    const OAUTH = { auths: { oauth: { type: "oauth2" } } } as unknown as IntegrationManifestView;
    /** The snapshot the sheet builds: a reader reaching `connections`, the last listing through `listedWith`. */
    const snapshotOf = (
      manifest: IntegrationManifestView,
      listedWith: string | null,
      connections: { id: string; label: string }[] = [],
    ) =>
      toolSnapshot(
        {
          active: true,
          manifest,
          tool_snapshot: { ...SNAPSHOT.summary, connection_id: listedWith },
          auths: [{ connections }],
        },
        "available",
        true,
      )!;
    const LINE = "Serveur lu sans connexion : un compte connecté peut voir d’autres outils.";
    const ANONYMOUS_HINT =
      "La lecture se fait sans connexion, avec la dernière version publiée de l’intégration.";
    const HINT = "La lecture se fait avec la dernière version publiée de l’intégration.";

    it("says a listing was read without a connection, and that the next read is too", () => {
      const html = tab({ decides: true, oauth: true, snapshot: snapshotOf(OAUTH, null) });
      expect(html).toContain('data-testid="integration-tool-snapshot-without-connection"');
      expect(html).toContain(LINE);
      expect(html).toContain(ANONYMOUS_HINT);
      expect(html).not.toContain(HINT);
    });

    it("says nothing new for an unauthenticated integration", () => {
      const html = tab({
        decides: true,
        oauth: false,
        snapshot: snapshotOf({} as IntegrationManifestView, null),
      });
      expect(html).not.toContain(LINE);
      expect(html).not.toContain(ANONYMOUS_HINT);
      expect(html).toContain(HINT);
    });

    it("names the connection of a connected listing, read again through it", () => {
      const html = tab({
        decides: true,
        oauth: true,
        snapshot: snapshotOf(OAUTH, CONNECTION, [{ id: CONNECTION, label: "Compte de Léa" }]),
      });
      expect(html).toContain("Via la connexion « Compte de Léa »");
      expect(html).not.toContain(LINE);
      expect(html).toContain(HINT);
      expect(html).not.toContain(ANONYMOUS_HINT);
    });
  });
});
