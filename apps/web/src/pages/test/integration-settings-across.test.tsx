// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Paramètres in « Tous les espaces »: the Configuration group opens where one of
 * the integration's spaces grants `integrations:configure`, and its sections, set in one space,
 * show no field there: only the way into a space. With a space selected, that space's grant alone.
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
      blockUserConnections={false}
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
) {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["integrations:read", ...workingGrants], "Studio"),
    testSpace("spc_b", ["integrations:read", "integrations:configure"], "Coffre"),
  ]);
  return renderInSpace(<Settings spaceIds={spaceIds} active={active} />, {
    overview,
    queryClient,
    initialEntries: ["/integrations/@acme/crm?integrationSettings=authentication#settings"],
  });
}

const GROUP = `>${agentsT("detail.settings.configurationGroup")}<`;
const SPACE_LINE = agentsT("detail.configuration.spaceLabel");
const NOTICE = 'data-testid="space-setting-notice"';
const AUTH_NONE = settingsT("integration.auth.none").replace(/'/g, "&#x27;");
const HINT = 'data-testid="activation-hint"';
const ACTIVATE = 'data-testid="detail-activate-btn"';

describe("an integration's configuration in « Tous les espaces »", () => {
  it("shows no field: the note enters the one space granting it", () => {
    const html = settings(true, []);
    expect(html).toContain(GROUP);
    expect(html).toContain(NOTICE);
    expect(html).toContain(agentsT("detail.configuration.spaceChoiceIn", { space: "Coffre" }));
    expect(html).not.toContain(AUTH_NONE);
    expect(html).not.toContain(SPACE_LINE);
  });

  it("shows no field of the working space even when it grants it: the reader picks a space", () => {
    const html = settings(true, ["integrations:configure"]);
    expect(html).toContain(NOTICE);
    expect(html).toContain(`>${agentsT("detail.configuration.spaceChoice")}`);
    expect(html).not.toContain(AUTH_NONE);
    expect(html).not.toContain(">Studio<");
  });

  it("draws nothing of the working space it is off in: the note enters the space it is on in", () => {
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

describe("an integration's organization level in « Tous les espaces »", () => {
  /** An oauth2 auth with a permission to choose: the organization's permission sets apply to it. */
  const OAUTH_DETAIL = {
    ...DETAIL,
    auths: [{ auth_key: "oauth", type: "oauth2", connections: [] }],
    manifest: {
      auths: {
        oauth: {
          type: "oauth2",
          scope_catalog: [{ value: "crm.read" }, { value: "crm.write" }],
        },
      },
    },
  } as unknown as IntegrationDetailWire;

  function OrgLevel({ spaceIds }: { spaceIds: string[] }) {
    const configureIn = useIntegrationSpaceAction("@acme/crm", "integrations:configure", spaceIds);
    return (
      <IntegrationSettings
        packageId="@acme/crm"
        detail={OAUTH_DETAIL}
        blockUserConnections={false}
        spaceIds={spaceIds}
        configureIn={configureIn}
        published
        isOwned={false}
        versionGrants={{ canRestore: false, canDelete: false }}
      />
    );
  }

  /** `extra`: the working space's effective set carries the organization's grants too. */
  function access(extra: string[]) {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", ["integrations:read", "integrations:configure", ...extra], "Studio"),
      testSpace("spc_b", ["integrations:read"], "Coffre"),
    ]);
    return renderInSpace(<OrgLevel spaceIds={["spc_a"]} />, {
      overview: true,
      queryClient,
      initialEntries: ["/integrations/@acme/crm?integrationSettings=access#settings"],
    });
  }

  const SCOPE_SETS = 'data-testid="scope-sets-list-oauth"';

  it("keeps the organization's permission sets beside the note of Accès", () => {
    const html = access(["org-integrations:configure"]);
    expect(html).toContain(NOTICE);
    expect(html).toContain(SCOPE_SETS);
  });

  it("draws no permission set for a reader who cannot configure the organization's level", () => {
    // CONTROL: the same page without the organization's grant keeps the note alone.
    const html = access([]);
    expect(html).toContain(NOTICE);
    expect(html).not.toContain(SCOPE_SETS);
  });
});

describe("an integration's configuration with a space selected", () => {
  it("follows the working space's grant alone", () => {
    expect(settings(false, [])).not.toContain(GROUP);
    const html = settings(false, ["integrations:configure"]);
    expect(html).toContain(GROUP);
    expect(html).not.toContain(NOTICE);
    expect(html).toContain(AUTH_NONE);
  });

  it("points at the header's « Activer » while it is off, without a second button", () => {
    const html = settings(false, ["integrations:configure"], ["spc_b"], false);
    expect(html).toContain(HINT);
    expect(html).toContain(settingsT("integrations.activate.hint").replace(/'/g, "&#x27;"));
    expect(html).not.toContain(ACTIVATE);
  });
});

// The tool review is one space's, like the sections of the Configuration group: in the mode it is
// never offered, the note leads into a space instead.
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

  it("offers no decision in « Tous les espaces », only the way into a space", () => {
    for (const html of [
      tools(true, ["integrations:configure"]),
      tools(true, ["integrations:configure"], ["spc_b"]),
      tools(true, []),
    ]) {
      expect(html).toContain(NOTICE);
      expect(html).toContain(agentsT("integrationTools.policy.reviewInSpace"));
      expect(html).not.toContain(REVIEW);
    }
  });

  it("points at « Activer » while the integration is off", () => {
    expect(tools(false, ["integrations:configure"], ["spc_b"], false)).toContain(HINT);
  });

  it("is absent where no space of the integration offers configuring it", () => {
    expect(tools(true, [], ["spc_a"])).not.toContain(POLICY);
    expect(tools(false, [])).not.toContain(POLICY);
  });

  it("shows plainly with a space selected", () => {
    const html = tools(false, ["integrations:configure"]);
    expect(html).toContain(REVIEW);
    expect(html).not.toContain(NOTICE);
  });

  it("opens the pending tool's review from its row for a reader who decides, only", () => {
    const ROW = 'aria-label="Examiner « search »"';
    expect(tools(false, ["integrations:configure"])).toContain(ROW);
    expect(tools(true, [])).not.toContain(ROW);
  });
});
