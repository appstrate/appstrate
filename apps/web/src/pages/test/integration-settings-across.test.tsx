// SPDX-License-Identifier: Apache-2.0

/**
 * An integration's Paramètres in « Tous les espaces »: the Configuration group opens where one of
 * the integration's spaces grants `integrations:configure`, or to whoever sets the organization's
 * level, and its sections are the organization's, never asking for a space. With a space selected,
 * that space's grant alone.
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
const { useConfiguresPackage } = await import("../../hooks/use-org-package-settings.ts");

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
  organization: { block_user_connections: false },
} as unknown as IntegrationDetailWire;

/** A remote server lists a tool the working space has not decided on yet. */
const PENDING_SEARCH: IntegrationDetailWire["tool_catalog"] = [
  { name: "search", status: "pending", origin: "listed", modified: false },
];

/** The page's wiring: whether some space of the integration configures it is the page's, handed down. */
function Settings({
  spaceIds,
  active,
  remote = false,
}: {
  spaceIds: string[];
  active: boolean;
  remote?: boolean;
}) {
  const canConfigure = useConfiguresPackage("integration", spaceIds);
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
      canConfigure={canConfigure}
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
    rest: "integrations/@acme/crm",
    search: "?integrationSettings=authentication#settings",
  });
}

const GROUP = `>${agentsT("detail.settings.configurationGroup")}<`;
const HINT = 'data-testid="activation-hint"';
const ACTIVATE = 'data-testid="detail-activate-btn"';
const NONE = settingsT("integration.auth.none").replace(/'/g, "&#x27;");

describe("an integration's configuration in « Tous les espaces »", () => {
  it("opens where another of its spaces grants it, the hidden working space unnamed", () => {
    const html = settings(true, []);
    expect(html).toContain(GROUP);
    expect(html).toContain(NONE);
    expect(html).not.toContain("Atelier");
    expect(html).not.toContain("Studio");
  });

  it("draws the organization's level even where the hidden space has it off", () => {
    // Active in Coffre only, off in the working space Studio: no hint, no « Activer » acting there.
    const html = settings(true, ["integrations:configure"], ["spc_b"], false);
    expect(html).toContain(NONE);
    expect(html).not.toContain(HINT);
    expect(html).not.toContain(ACTIVATE);
  });

  it("opens to whoever sets the organization's level, configuring it in no space", () => {
    expect(settings(true, ["org-integrations:configure"], ["spc_a"])).toContain(GROUP);
  });

  it("stays closed when none of its spaces grants it", () => {
    // CONTROL: the integration is active in the working space only, which refuses.
    expect(settings(true, [], ["spc_a"])).not.toContain(GROUP);
  });
});

describe("an integration's configuration with a space selected", () => {
  it("follows the working space's grant alone", () => {
    expect(settings(false, [])).not.toContain(GROUP);
    expect(settings(false, ["integrations:configure"])).toContain(GROUP);
  });

  it("points at the header's « Activer » while it is off, without a second button", () => {
    const html = settings(false, ["integrations:configure"], ["spc_b"], false);
    expect(html).toContain(HINT);
    expect(html).toContain(settingsT("integrations.activate.hint").replace(/'/g, "&#x27;"));
    expect(html).not.toContain(ACTIVATE);
  });
});

// The tool review: the working space's decisions with a space selected; in « Tous les espaces »
// the organization's alone, read from its own policy, for whoever sets them.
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
    policyKey: unknown[] = POLICY_KEY,
  ) {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", ["integrations:read", ...workingGrants], "Studio"),
      testSpace("spc_b", ["integrations:read", "integrations:configure"], "Coffre"),
    ]);
    queryClient.setQueryData(policyKey, {
      listed: [{ name: "search", fingerprint: "s", definition: {} }],
      approvals: [],
      blocks: [],
    });
    return renderInSpace(<Settings spaceIds={spaceIds} active={active} remote />, {
      overview,
      queryClient,
      rest: "integrations/@acme/crm",
      search: "?integrationSettings=tools#settings",
    });
  }

  const ORG_POLICY_KEY = [
    "get",
    "/api/org-integrations/{scope}/{name}/tool-policy",
    { params: { path: { scope: "@acme", name: "crm" }, header: { "X-Org-Id": "org_1" } } },
  ];

  it("reviews the organization's decisions in « Tous les espaces », for whoever sets them", () => {
    const html = tools(true, ["org-integrations:configure"], ["spc_b"], true, ORG_POLICY_KEY);
    expect(html).toContain(REVIEW);
  });

  it("decides nothing in « Tous les espaces » without the organization's right", () => {
    // The working space would review it: the mode does not read the space's decisions.
    const html = tools(true, ["integrations:configure"]);
    expect(html).toContain(POLICY);
    expect(html).not.toContain(REVIEW);
  });

  it("is absent where no space of the integration offers configuring it", () => {
    expect(tools(true, [], ["spc_a"])).not.toContain(POLICY);
    expect(tools(false, [])).not.toContain(POLICY);
  });

  it("shows plainly with a space selected", () => {
    expect(tools(false, ["integrations:configure"])).toContain(REVIEW);
  });

  it("opens the pending tool's review from its row for a reader who decides, only", () => {
    const ROW = 'aria-label="Examiner « search »"';
    expect(tools(false, ["integrations:configure"])).toContain(ROW);
    expect(tools(true, [])).not.toContain(ROW);
  });
});
