// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Paramètres in « Tous les espaces »: the Configuration group opens where one of
 * the integration's spaces grants `integrations:configure`, and its sections start with the space
 * they are set in, named, with the way to another. With a space selected, that space's grant alone.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";
import type { IntegrationDetailWire } from "../../hooks/use-integrations.ts";

installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
// The editor's theme store touches the document root on import.
await import("sonner");
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    documentElement: { classList: { add: () => {}, remove: () => {} } },
    querySelector: () => null,
  },
});
afterAll(() => {
  Reflect.deleteProperty(globalThis, "document");
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { $api } = await import("../../api/client.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { IntegrationSettings } = await import("../integration-detail.tsx");
const { useIntegrationSpaceAction } =
  await import("../../components/integration-detail/use-integration-space.ts");

await i18nReady;
await i18n.changeLanguage("fr");
const agentsT = i18n.getFixedT("fr", "agents");
const settingsT = i18n.getFixedT("fr", "settings");

const DETAIL = {
  active: true,
  auths: [],
  manifest: {},
  tool_catalog: [],
  block_user_connections: false,
  organization_blocks_user_connections: false,
} as unknown as IntegrationDetailWire;

/** A remote server lists a tool the working space has not decided on yet. */
const PENDING_SEARCH: IntegrationDetailWire["tool_catalog"] = [
  { name: "search", status: "pending", origin: "listed", modified: false },
];

/** The page's wiring: the configuration space is the page's, handed down. */
function Settings({
  spaceIds,
  active,
  remote = false,
}: {
  spaceIds: string[];
  active: boolean;
  remote?: boolean;
}) {
  const configureIn = useIntegrationSpaceAction("@acme/crm", "integrations:configure", spaceIds);
  return (
    <IntegrationSettings
      packageId="@acme/crm"
      detail={{
        ...DETAIL,
        active,
        tool_catalog: remote ? PENDING_SEARCH : DETAIL.tool_catalog,
        manifest: (remote
          ? {
              source: {
                kind: "remote",
                remote: { url: "https://mcp.acme.test", transport: "streamable-http" },
              },
            }
          : {}) as typeof DETAIL.manifest,
      }}
      spaceIds={spaceIds}
      configureIn={configureIn}
      published
      isOwned={false}
      versionGrants={{ canRestore: false, canDelete: false }}
    />
  );
}

function settings(
  overview: boolean,
  workingGrants: string[],
  spaceIds = ["spc_a", "spc_b"],
  active = true,
  section = "authentication",
  overrides: unknown[] = [],
) {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["integrations:read", ...workingGrants], "Studio"),
    testSpace("spc_b", ["integrations:read", "integrations:configure"], "Coffre"),
  ]);
  // The organization's own read, which a holder of its configure grant is answered.
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/org-packages/{scope}/{name}/settings", {
      params: { path: { scope: "@acme", name: "crm" }, header: { "X-Org-Id": "org_1" } },
    }).queryKey,
    {
      object: "org_package_settings",
      packageId: "@acme/crm",
      type: "integration",
      modelId: null,
      generation_config: null,
      proxyId: null,
      values: {},
      locked_fields: [],
      block_user_connections: false,
      overrides,
    },
  );
  return renderInSpace(<Settings spaceIds={spaceIds} active={active} />, {
    overview,
    queryClient,
    initialEntries: [`/integrations/@acme/crm?integrationSettings=${section}#settings`],
  });
}

const GROUP = `>${agentsT("detail.settings.configurationGroup")}<`;
const SPACE_LINE = agentsT("detail.configuration.spaceLabel");
const HINT = 'data-testid="activation-hint"';
const ACTIVATE = 'data-testid="detail-activate-btn"';

describe("an integration's configuration in « Tous les espaces »", () => {
  it("opens where another of its spaces grants it, naming the working space the role refuses", () => {
    const html = settings(true, []);
    expect(html).toContain(GROUP);
    expect(html).toContain(SPACE_LINE);
    expect(html).toContain(
      settingsT("integration.config.roleLimitIn", { space: "Studio" }).replace(/'/g, "&#x27;"),
    );
  });

  it("shows the section from the working space when it grants it, the space named", () => {
    const html = settings(true, ["integrations:configure"]);
    expect(html).toContain(SPACE_LINE);
    expect(html).toContain(">Studio<");
    expect(html).toContain(settingsT("integration.auth.none").replace(/'/g, "&#x27;"));
  });

  it("draws nothing of the working space it is off in: the line enters the space it is on in", () => {
    // Active in Coffre only, off in the working space Studio: no hint, no « Activer » acting there.
    const html = settings(true, ["integrations:configure"], ["spc_b"], false);
    expect(html).toContain(agentsT("detail.configuration.spaceChoiceIn", { space: "Coffre" }));
    expect(html).not.toContain(HINT);
    expect(html).not.toContain(ACTIVATE);
    expect(html).not.toContain("Studio");
  });

  it("stays closed when none of its spaces grants it", () => {
    // CONTROL: the integration is active in the working space only, which refuses.
    expect(settings(true, [], ["spc_a"])).not.toContain(GROUP);
  });
});

describe("an integration's configuration with a space selected", () => {
  it("follows the working space's grant alone", () => {
    expect(settings(false, [])).not.toContain(GROUP);
    const html = settings(false, ["integrations:configure"]);
    expect(html).toContain(GROUP);
    expect(html).not.toContain(SPACE_LINE);
  });

  it("points at the header's « Activer » while it is off, without a second button", () => {
    const html = settings(false, ["integrations:configure"], ["spc_b"], false);
    expect(html).toContain(HINT);
    expect(html).toContain(settingsT("integrations.activate.hint").replace(/'/g, "&#x27;"));
    expect(html).not.toContain(ACTIVATE);
  });
});

describe("an integration's access rules", () => {
  const ORG_SWITCH = 'data-testid="org-block-user-connections-section"';
  const SPACE_SWITCH = 'data-testid="block-user-connections-section"';
  const ORG_GROUP = settingsT("integration.clients.orgGroup");
  /** The two rules' radios. */
  const orgRadios = (html: string) =>
    html.match(/<button[^>]*data-testid="org-block-mode-[a-z-]+"[^>]*>/g) ?? [];

  it("opens with the organization's switch in « Tous les espaces », whatever the working space", () => {
    // The working space refuses configuring and the space line comes after the organization's group.
    const html = settings(true, [], ["spc_a", "spc_b"], true, "access");
    expect(html).toContain(ORG_SWITCH);
    expect(html).toContain(ORG_GROUP);
    expect(html).not.toContain(SPACE_SWITCH);
    expect(html.indexOf(ORG_SWITCH)).toBeLessThan(html.indexOf(SPACE_LINE));
  });

  it("shows it even when the integration is active in no space the reader works from", () => {
    const html = settings(true, [], ["spc_b"], false, "access");
    expect(html).toContain(ORG_SWITCH);
  });

  it("is read-only with the role notice without org-integrations:configure", () => {
    const html = settings(true, [], ["spc_a", "spc_b"], true, "access");
    expect(html).toContain(settingsT("packageOrg.block.roleLimit"));
    expect(orgRadios(html)).toHaveLength(2);
    for (const radio of orgRadios(html)) expect(radio).toContain("data-disabled");
  });

  it("is editable for a holder of org-integrations:configure", () => {
    const html = settings(true, ["org-integrations:configure"], ["spc_a", "spc_b"], true, "access");
    expect(html).not.toContain(settingsT("packageOrg.block.roleLimit"));
    expect(orgRadios(html)).toHaveLength(2);
    for (const radio of orgRadios(html)) expect(radio).not.toContain("data-disabled");
    expect(html).toContain(settingsT("packageOrg.block.eachSpace"));
    expect(html).toContain(settingsT("packageOrg.block.everywhere"));
  });

  it("lists the spaces that block by themselves, reverting where the reader configures", () => {
    const html = settings(
      true,
      ["org-integrations:configure"],
      ["spc_a", "spc_b"],
      true,
      "access",
      [
        { spaceId: "spc_a", block_user_connections: true },
        { spaceId: "spc_b", block_user_connections: true },
      ],
    );
    expect(html).toContain('data-testid="org-overrides-block"');
    expect(html).toContain(settingsT("packageOrg.block.overridden", { count: 2 }));
    // Coffre grants configuring, Studio (the working space) does not: one revert.
    expect(html.split(`>${settingsT("packageOrg.revert")}<`).length - 1).toBe(1);
  });

  it("draws no override line when no space blocks by itself", () => {
    const html = settings(true, ["org-integrations:configure"], ["spc_a", "spc_b"], true, "access");
    expect(html).not.toContain("org-overrides-block");
  });

  it("CONTROL: is the space's own switch with a space selected, no organization group", () => {
    const html = settings(false, ["integrations:configure"], ["spc_a", "spc_b"], true, "access");
    expect(html).toContain(SPACE_SWITCH);
    expect(html).not.toContain(ORG_SWITCH);
  });

  it("opens with « Niveau », naming the organization in the mode and the space out of it", () => {
    const level = (html: string) =>
      html.match(/<button[^>]*data-testid="settings-level-select"[^>]*>.*?<\/button>/s)?.[0] ?? "";
    const overview = settings(
      true,
      ["org-integrations:configure"],
      ["spc_a", "spc_b"],
      true,
      "access",
    );
    expect(level(overview)).toContain(settingsT("packageOrg.level.organization"));
    expect(overview.indexOf("settings-level-select")).toBeLessThan(overview.indexOf(ORG_SWITCH));
    const inSpace = settings(false, ["integrations:configure"], ["spc_a", "spc_b"], true, "access");
    expect(level(inSpace)).toContain(">Studio<");
  });

  it("CONTROL: opens Authentification without « Niveau »", () => {
    expect(settings(false, ["integrations:configure"])).not.toContain("settings-level-select");
  });
});

// The tool review is one space's, like the sections of the Configuration group: it follows the
// same lines and never reads or writes a space the page does not name.
describe("an integration's tool review", () => {
  const POLICY = 'data-testid="integration-tool-policy"';
  // What a reader who may decide is shown of the pending tool: the notice that opens its review.
  const REVIEW = 'data-testid="tool-review-notice"';
  const POLICY_KEY = [
    "get",
    "/api/integrations/{packageId}/tool-policy",
    {
      params: {
        path: { packageId: "@acme/crm" },
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
      },
    },
  ];

  function tools(
    overview: boolean,
    workingGrants: string[],
    spaceIds = ["spc_a", "spc_b"],
    active = true,
  ) {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", ["integrations:read", ...workingGrants], "Studio"),
      testSpace("spc_b", ["integrations:read", "integrations:configure"], "Coffre"),
    ]);
    queryClient.setQueryData(POLICY_KEY, {
      listed: [{ name: "search", fingerprint: "s", definition: {} }],
      approvals: [],
      blocks: [],
    });
    return renderInSpace(<Settings spaceIds={spaceIds} active={active} remote />, {
      overview,
      queryClient,
      initialEntries: ["/integrations/@acme/crm?integrationSettings=tools#settings"],
    });
  }

  it("names the space it is set in, in « Tous les espaces »", () => {
    const html = tools(true, ["integrations:configure"]);
    expect(html).toContain(SPACE_LINE);
    expect(html).toContain(REVIEW);
  });

  it("reads nothing of the working space it is off in", () => {
    const html = tools(true, ["integrations:configure"], ["spc_b"]);
    expect(html).toContain(SPACE_LINE);
    expect(html).not.toContain(REVIEW);
  });

  it("points at « Activer » while the integration is off, and says what the role refuses", () => {
    expect(tools(false, ["integrations:configure"], ["spc_b"], false)).toContain(HINT);
    const refused = tools(true, []);
    expect(refused).toContain(
      settingsT("integration.config.roleLimitIn", { space: "Studio" }).replace(/'/g, "&#x27;"),
    );
    expect(refused).not.toContain(REVIEW);
  });

  it("is absent where no space of the integration offers configuring it", () => {
    expect(tools(true, [], ["spc_a"])).not.toContain(POLICY);
    expect(tools(false, [])).not.toContain(POLICY);
  });

  it("shows plainly with a space selected", () => {
    const html = tools(false, ["integrations:configure"]);
    expect(html).toContain(REVIEW);
    expect(html).not.toContain(SPACE_LINE);
  });

  it("opens the pending tool's review from its row for a reader who decides, only", () => {
    const ROW = 'aria-label="Examiner « search »"';
    expect(tools(false, ["integrations:configure"])).toContain(ROW);
    expect(tools(true, [])).not.toContain(ROW);
  });
});
