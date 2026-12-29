// SPDX-License-Identifier: Apache-2.0

/**
 * The integration overview. Its dependents come from the package read, which
 * counts the organization's agents in every space; it names and links only the
 * ones this space lists, the others' pages answering 404 from here. Its tools
 * stat opens Paramètres › Outils at the section's own address. In « Tous les espaces » its
 * connection figures are the reader's own across the integration's spaces, as its index card counts.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { libraryItem } from "../../../test/library-item.ts";
import { integrationClient } from "../../../test/integration-client.ts";
import type { LibraryPackageItem } from "../../../hooks/use-library.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { IntegrationOverview } = await import("../integration-overview.tsx");
const { agentsKeys } = await import("../../../lib/query-keys.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const i18nModule = await import("../../../i18n.ts");
type IntegrationDetailWire = import("../../../hooks/use-integrations.ts").IntegrationDetailWire;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ORG_ID = "org_1";
const SPACE_ID = "spc_a";

const AVAILABILITY = {
  via: "shared",
  state: "active",
  shared_by: { user_id: "u_2", name: "Ada" },
  access: { all_team_spaces: false, space_ids: [] },
  allowed_actions: [],
  active_by_default: false,
};

const DETAIL = {
  active: true,
  availability: AVAILABILITY,
  display_name: "Gmail",
  icon: null,
  manifest: { display_name: "Gmail" },
  auths: [{ auth_key: "api", type: "api_key", connections: [] }],
  tool_catalog: [{ name: "send" }, { name: "read" }],
} as unknown as IntegrationDetailWire;

/** An unauthenticated integration (AFPS §7.2): it declares no auths, so binds no connection. */
const UNAUTHENTICATED = { ...DETAIL, auths: [] } as unknown as IntegrationDetailWire;

const connection = (
  spaceId: string | null,
  needsReconnection: boolean,
  orgId = ORG_ID,
  authKey = "oauth",
) => ({
  org: { id: orgId, name: "Acme" },
  space: spaceId ? { id: spaceId, name: spaceId } : null,
  needs_reconnection: needsReconnection,
  auth_key: authKey,
});

const MY_CONNECTIONS = {
  object: "list",
  hasMore: false,
  data: [
    {
      source_id: "@acme/gmail",
      connections: [
        connection("spc_b", false),
        connection(null, true),
        connection("spc_c", true),
        connection(null, false, "org_other"),
      ],
    },
    { source_id: "@acme/other", connections: [connection(null, false)] },
  ],
};

function renderOverview(
  dependentIds: string[],
  {
    spanning = false,
    spaceIds,
    detail = DETAIL,
    entry = {},
    permissions = ["integrations:read", "spaces:read"],
    clients = {},
    configures = false,
  }: {
    spanning?: boolean;
    spaceIds?: string[];
    detail?: IntegrationDetailWire;
    /** Offer overrides of the library entry the audience row reads; the availability repeats them. */
    entry?: Partial<Pick<LibraryPackageItem, "access" | "allowed_actions" | "active_by_default">>;
    /** The reader's grants in the working space; `spaces:read` opens the package's sheet. */
    permissions?: string[];
    /** The OAuth clients the working space lists, by auth key. */
    clients?: Record<string, ReturnType<typeof integrationClient>[]>;
    /** The reader may configure the integration's authentication. */
    configures?: boolean;
  } = {},
): string {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", permissions, "Studio"),
    testSpace("spc_b", ["integrations:read"], "Coffre"),
  ]);
  queryClient.setQueryData(["get", "/api/me/connections", {}], MY_CONNECTIONS);
  queryClient.setQueryData(
    ["get", "/api/library", { params: { header: { "X-Org-Id": ORG_ID } } }],
    {
      spaces: [],
      packages: {
        agent: [],
        skill: [],
        integration: [
          libraryItem({
            id: "@acme/gmail",
            type: "integration",
            name: "Gmail",
            home_space_id: "spc_b",
            home_writable: false,
            allowed_actions: [],
            placements: [],
            ...entry,
          }),
        ],
      },
    },
  );
  for (const [authKey, data] of Object.entries(clients)) {
    queryClient.setQueryData(
      [
        "get",
        "/api/integrations/{packageId}/auths/{authKey}/clients",
        {
          params: {
            path: { packageId: "@acme/gmail", authKey },
            header: { "X-Org-Id": ORG_ID, "X-Space-Id": SPACE_ID },
          },
        },
      ],
      { object: "list", hasMore: false, data, default: null, automatic: null },
    );
  }
  queryClient.setQueryData(agentsKeys.list(ORG_ID, SPACE_ID), [
    { id: "@acme/here", display_name: "Ici" },
    { id: "@acme/unrelated", display_name: "Sans rapport" },
  ]);
  return renderInSpace(
    <IntegrationOverview
      facts={{
        id: "@acme/gmail",
        displayName: "Gmail",
        type: "integration",
        source: "local",
        homeSpaceId: "spc_b",
        spaceIds,
      }}
      description="Lit et envoie des messages."
      detail={{
        ...detail,
        availability: detail.availability && { ...detail.availability, ...entry },
      }}
      dependentIds={dependentIds}
      onOpenConnections={() => {}}
      onConfigureAuth={configures ? () => {} : undefined}
    />,
    {
      spanning,
      orgId: ORG_ID,
      spaceId: SPACE_ID,
      queryClient,
      rest: "integrations/@acme/gmail",
      search: "?other=1",
    },
  );
}

/** The value of the stat labelled `label`. */
function statValue(html: string, label: string): string | undefined {
  return new RegExp(`>${label}</dt><dd[^>]*>([^<]*)</dd>`).exec(html)?.[1];
}

describe("the integration overview", () => {
  it("counts and links only the dependents this space lists", () => {
    const html = renderOverview(["@acme/here", "@acme/elsewhere"]);
    const t = i18nModule.default.getFixedT("fr", "settings");
    expect(statValue(html, t("integration.summary.agentsCount"))).toBe("1");
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/here"');
    expect(html).not.toContain("@acme/elsewhere");
    expect(html).not.toContain("@acme/unrelated");
  });

  it("opens the tools on the sheet's « Outils » tab, carrying nothing else", () => {
    const html = renderOverview([]);
    expect(html).toContain('href="/o/acme/packages/@acme/gmail#tools"');
  });

  it("draws the tools stat with no link for a reader the sheet does not open for", () => {
    const html = renderOverview([], { permissions: ["integrations:read"] });
    expect(html).not.toContain('href="/o/acme/packages/@acme/gmail');
  });

  it("counts the working space's connections in one space", () => {
    const html = renderOverview([], { spaceIds: ["spc_a", "spc_b"] });
    const t = i18nModule.default.getFixedT("fr", "settings");
    expect(statValue(html, t("integration.summary.connections"))).toBe("0");
  });

  it("counts the reader's own connections across the integration's spaces, spanning spaces", () => {
    const html = renderOverview([], { spanning: true, spaceIds: ["spc_a", "spc_b"] });
    const t = i18nModule.default.getFixedT("fr", "settings");
    // The space-scoped one in spc_b and the org-scoped one; not spc_c's, not another org's.
    expect(statValue(html, t("integration.summary.connections"))).toBe("2");
    expect(statValue(html, t("integration.summary.reauthorize"))).toBe("1");
  });

  it("waits for the integration's spaces before giving a figure across spaces", () => {
    const html = renderOverview([], { spanning: true });
    const t = i18nModule.default.getFixedT("fr", "settings");
    const label = t("integration.summary.connections");
    expect(statValue(html, label)).toBeUndefined();
    expect(html).toMatch(new RegExp(`>${label}</dt><dd[^>]*><span class="relative block`));
  });

  it("says there is nothing to connect for an integration declaring no auths", () => {
    const t = i18nModule.default.getFixedT("fr", "settings");
    for (const spanning of [false, true]) {
      const html = renderOverview([], {
        spanning,
        spaceIds: ["spc_a", "spc_b"],
        detail: UNAUTHENTICATED,
      });
      expect(html).toContain(t("integration.auth.none"));
      expect(html).not.toContain(t("integration.summary.connections"));
      expect(html).not.toContain(t("integration.summary.reauthorize"));
    }
  });

  describe("an OAuth client whose server changed", () => {
    const t = i18nModule.default.getFixedT("fr", "settings");
    const oauth = {
      ...DETAIL,
      auths: [
        {
          auth_key: "oauth",
          type: "oauth2",
          connections: [],
          has_oauth_client: true,
          client_auto_provisioned: false,
        },
      ],
    } as unknown as IntegrationDetailWire;
    const listing = (serverChanged: boolean) => ({
      detail: oauth,
      clients: {
        oauth: [
          integrationClient("icl_a"),
          integrationClient("icl_b", { server_changed: serverChanged }),
        ],
      },
    });

    it("is a point to check, fixed where its credentials are saved", () => {
      const html = renderOverview([], { ...listing(true), configures: true });
      expect(html).toContain(t("integration.health.title"));
      expect(html).toContain("client OAuth à enregistrer à nouveau, son serveur a changé");
      expect(html).toContain("Corriger");
    });

    it("names the space it was read in, from « Tous les espaces »", () => {
      const html = renderOverview([], { ...listing(true), spanning: true, spaceIds: ["spc_a"] });
      expect(html).toContain("à enregistrer à nouveau dans Studio, son serveur a changé");
    });

    it("tells a reader who cannot fix it that an administrator does", () => {
      const html = renderOverview([], listing(true));
      expect(html).toContain(t("integration.health.adminRequired"));
      expect(html).not.toContain("Corriger");
    });

    it("CONTROL: nothing to check while every client serves the integration's server", () => {
      const html = renderOverview([], listing(false));
      expect(html).not.toContain(t("integration.health.title"));
    });
  });

  describe("the package card", () => {
    const t = i18nModule.default.getFixedT("fr", "settings");
    it("says how the working space got the integration", () => {
      const html = renderOverview([]);
      expect(html).toContain(t("packages.availability.here"));
      expect(html).toContain(t("packages.availability.sharedBy_integration", { name: "Ada" }));
      expect(html).toContain("@acme/gmail");
      expect(html).toContain(t("catalogue.homeSpace"));
    });

    it("says nothing of the working space in « Tous les espaces », which has none", () => {
      const html = renderOverview([], { spanning: true, spaceIds: ["spc_a"] });
      expect(html).not.toContain(t("packages.availability.here"));
      // CONTROL: the card stands, with the spaces it is active in.
      expect(html).toContain("@acme/gmail</code>");
      expect(html).toContain('data-testid="package-spaces"');
    });

    it("says who can use it only when the offer stands or the reader may change it", () => {
      const none = renderOverview([]);
      expect(none).not.toContain('data-testid="package-audience"');
      for (const patch of [
        { allowed_actions: ["set_axis" as const] },
        { access: { all_team_spaces: true, space_ids: [] } },
      ]) {
        const html = renderOverview([], { entry: patch });
        expect(html).toContain('data-testid="package-audience"');
      }
    });
  });
});
