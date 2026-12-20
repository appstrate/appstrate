// SPDX-License-Identifier: Apache-2.0

/**
 * A space's default client is set from inside that space: in « Tous les espaces » its field is not
 * drawn, while the organization's default stays with whoever manages the organization's clients.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import { integrationClient } from "../../../test/integration-client.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { ClientsTable } = await import("../clients-table.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
type IntegrationClient = import("../../../hooks/use-integrations.ts").IntegrationClient;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const PACKAGE = "@acme/gmail";
const ORG_MANAGER = ["integrations:read", "integrations:configure", "org-integrations:configure"];

/** Reaches every space of the organization. */
const orgWide = (ref: string) => integrationClient(ref, { all_team_spaces: true });

function renderTable({
  overview,
  loaded = true,
  spaceDefault = { client_ref: "org_a", inherited: false },
  automatic = null,
  permissions = ORG_MANAGER,
  personalState,
  enforced = false,
  ownChoices = [],
}: {
  overview: boolean;
  loaded?: boolean;
  spaceDefault?: { client_ref: string; inherited: boolean };
  automatic?: { client_ref: string } | null;
  /** The reader's grants in the working space. */
  permissions?: string[];
  /** The working space is the reader's personal one, the integration's `availability.state` there. */
  personalState?: "active" | "inactive" | "none";
  /** The organization enforces its default. */
  enforced?: boolean;
  /** The spaces holding a choice of their own, by the client each chose. */
  ownChoices?: { id: string; value: string }[];
}) {
  const queryClient = memberSpaceClient([
    { ...testSpace("spc_a", permissions), personal: personalState !== undefined },
    testSpace("spc_b", ORG_MANAGER),
  ]);
  if (personalState)
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}", {
        params: {
          path: { packageId: PACKAGE },
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        },
      }).queryKey,
      { availability: { via: "system", state: personalState, shared_by: null } },
    );
  // An organization integration homed in another team space: an empty access serves it.
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } })
      .queryKey,
    {
      spaces: [],
      packages: {
        agent: [],
        skill: [],
        integration: [
          { id: PACKAGE, type: "integration", source: "local", home_space_id: "spc_b" },
        ],
      },
    },
  );
  const envelope = (clients: IntegrationClient[], level: "space" | "org") => ({
    object: "list",
    hasMore: false,
    default: level === "space" ? spaceDefault : { client_ref: "org_a", inherited: false },
    automatic: level === "space" ? automatic : null,
    org_default_ref: "org_a",
    default_enforced: enforced,
    ...(level === "org"
      ? { overrides: ownChoices.map((space) => ({ ...space, name: space.id, can_reset: true })) }
      : {}),
    data: clients,
  });
  if (loaded) {
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}/auths/{authKey}/clients", {
        params: {
          path: { packageId: PACKAGE, authKey: "primary" },
          header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
        },
      }).queryKey,
      envelope([orgWide("org_a"), integrationClient("sp_1")], "space"),
    );
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/auths/{authKey}/clients", {
        params: {
          path: { scope: "@acme", name: "gmail", authKey: "primary" },
          header: { "X-Org-Id": "org_1" },
        },
      }).queryKey,
      envelope([orgWide("org_a"), integrationClient("sp_1"), integrationClient("sp_9")], "org"),
    );
  }
  return renderInSpace(
    <ClientsTable
      packageId={PACKAGE}
      authKey="primary"
      autoProvisioned={false}
      systemClients={[]}
    />,
    { spanning: overview, queryClient, orgId: "org_1", spaceId: "spc_a" },
  );
}

describe("the default-client fields", () => {
  it("draws no space field in « Tous les espaces », the org's for its manager", () => {
    const html = renderTable({ overview: true });
    expect(html).not.toContain("space-default-client-primary");
    expect(html).toContain("org-default-client-primary");
  });

  it("CONTROL: draws both inside the space", () => {
    const html = renderTable({ overview: false });
    expect(html).toContain("space-default-client-primary");
    expect(html).toContain("org-default-client-primary");
  });

  it("draws no space field in a personal space nothing offers the integration to, where it cannot run", () => {
    expect(renderTable({ overview: false, personalState: "none" })).not.toContain(
      "space-default-client-primary",
    );
    // CONTROL: offered there (or switched on), its default is the space's to choose.
    expect(renderTable({ overview: false, personalState: "active" })).toContain(
      "space-default-client-primary",
    );
  });

  it("lists, inside the space, only the clients reaching it, with no owner of their own", () => {
    const html = renderTable({ overview: false });
    expect(html).toContain("oauth-client-access-org_a");
    expect(html).toContain("oauth-client-access-sp_1");
    expect(html).not.toContain("oauth-client-access-sp_9");
    expect(html).not.toContain("oauth-client-owner-");
    expect(html).toContain('title="Tous les espaces d\'équipe"');
    expect(html).toContain('title="Le propriétaire de l\'intégration seulement"');
  });

  it("lists, in « Tous les espaces », the org list's clients", () => {
    const html = renderTable({ overview: true });
    for (const ref of ["org_a", "sp_1", "sp_9"]) {
      expect(html).toContain(`oauth-client-access-${ref}`);
    }
  });

  it("offers the organization's manager the enforcement switch, off by default", () => {
    const html = renderTable({ overview: false });
    expect(html).toContain("enforce-org-client-primary");
    expect(html).toContain("Imposer ce client à tous les espaces");
    expect(html).not.toContain("L'organisation impose son client par défaut");
    // Drawn in « Tous les espaces » too: the rule is the organization's.
    expect(renderTable({ overview: true })).toContain("enforce-org-client-primary");
  });

  it("draws no enforcement switch for who does not manage the organization's clients", () => {
    const html = renderTable({
      overview: false,
      permissions: ["integrations:read", "integrations:configure"],
    });
    expect(html).toContain("space-default-client-primary");
    expect(html).not.toContain("enforce-org-client-primary");
  });

  it("while the organization enforces its default, the space's field reads as text with the reason", () => {
    const html = renderTable({
      overview: false,
      enforced: true,
      spaceDefault: { client_ref: "org_a", inherited: true },
      automatic: { client_ref: "org_a" },
    });
    expect(html).toContain("L'organisation impose son client par défaut");
    // No select for the space: its testid sits on a paragraph, naming the enforced client.
    expect(html).toMatch(
      /<p[^>]*data-testid="space-default-client-primary">org_a\.apps\.example\.com<\/p>/,
    );
    expect(html).toMatch(
      /aria-checked="true"[^>]*data-testid="enforce-org-client-primary"|data-testid="enforce-org-client-primary"[^>]*aria-checked="true"/,
    );
  });

  it("names the spaces holding their own choice under the organization's field, as its other settings", () => {
    const pill = 'data-testid="overrides-pill"';
    expect(renderTable({ overview: true })).not.toContain(pill);
    const html = renderTable({ overview: true, ownChoices: [{ id: "spc_b", value: "sp_1" }] });
    expect(html).toContain(pill);
    expect(html).toContain("Réécrit dans 1 espace");
  });

  it("while enforced, says the spaces' choices are ignored, and still offers them", () => {
    const html = renderTable({
      overview: true,
      enforced: true,
      ownChoices: [
        { id: "spc_a", value: "sp_1" },
        { id: "spc_b", value: "sp_9" },
      ],
    });
    expect(html).toContain('data-testid="overrides-pill"');
    expect(html).toContain("Choix ignorés dans 2 espaces");
    expect(html).not.toContain("Réécrit dans");
  });

  it("waits with one field per field to come, plus the organization's heading", () => {
    // A field's select bar, and the group heading's line.
    const count = (html: string, cls: string) => html.split(cls).length - 1;
    const inSpace = renderTable({ overview: false, loaded: false });
    const overview = renderTable({ overview: true, loaded: false });
    expect(count(inSpace, "mt-3 h-10")).toBe(2);
    expect(count(overview, "mt-3 h-10")).toBe(1);
    expect(count(inSpace, "text-base font-semibold")).toBe(1);
  });
});

describe("the space field's « Automatique » option", () => {
  const automaticLabel = (client: string) =>
    i18nModule.default.t("settings:integration.clients.inheritFrom", { client });

  it("names the client the server resolves the space to, not one the table would guess", () => {
    // The org default reaches the space; only the server's `automatic` says sp_1.
    const html = renderTable({
      overview: false,
      spaceDefault: { client_ref: "sp_1", inherited: true },
      automatic: { client_ref: "sp_1" },
    });
    expect(html).toContain(automaticLabel("sp_1.apps.example.com"));
    expect(html).not.toContain(automaticLabel("org_a.apps.example.com"));
  });

  const unresolved = (permissions: string[]) =>
    renderTable({
      overview: false,
      spaceDefault: { client_ref: "sp_1", inherited: true },
      automatic: null,
      permissions,
    });
  const said = (key: string) => automaticLabel(i18nModule.default.t(`settings:${key}`));

  it("says, when nothing resolves, that whoever may choose picks at each connection", () => {
    const html = unresolved(ORG_MANAGER);
    expect(html).toContain(said("integration.clients.inheritChoose"));
    expect(html).not.toContain(said("integration.clients.inheritNone"));
  });

  it("tells a member who may not choose that an administrator must pick one", () => {
    const html = unresolved(["integrations:read"]);
    expect(html).toContain(said("integration.clients.inheritNone"));
    expect(html).not.toContain(said("integration.clients.inheritChoose"));
  });
});
