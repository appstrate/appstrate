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
const { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } =
  await import("../../test/space-context.ts");
const { $api } = await import("../../api/client.ts");
const { IntegrationConfiguration } = await import("../integration-detail.tsx");
const { useConfiguresPackage } = await import("../../hooks/use-org-package-settings.ts");

await i18nReady;
await i18n.changeLanguage("fr");
const settingsT = i18n.getFixedT("fr", "settings");

const DETAIL = {
  active: true,
  auths: [],
  manifest: {},
  tool_catalog: [],
  block_user_connections: false,
  refuse_broader_connections: false,
  organization: { block_user_connections: false, refuse_broader_connections: false },
} as unknown as IntegrationDetailWire;

/** A remote server lists a tool the organization allows, and one it has not decided on yet. */
const REMOTE_TOOLS: IntegrationDetailWire["tool_catalog"] = [
  {
    name: "fetch",
    status: "available",
    organization_status: "available",
    unblocked_status: "available",
    origin: "declared",
    modified: false,
  },
  {
    name: "search",
    status: "pending",
    organization_status: "pending",
    unblocked_status: "pending",
    origin: "listed",
    modified: false,
  },
];

/** Two spaces withdrew « fetch » on their own. */
const SPACE_BLOCKS = {
  tools: [
    {
      tool_name: "fetch",
      spaces: ["spc_a", "spc_b"].map((id) => ({
        id,
        name: id,
        value: { blocked_by: null, blocked_at: "2026-12-12T10:00:00.000Z" },
        can_reset: true,
      })),
    },
  ],
};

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
    <IntegrationConfiguration
      packageId="@acme/crm"
      detail={{
        ...DETAIL,
        active,
        tool_catalog: remote ? REMOTE_TOOLS : DETAIL.tool_catalog,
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
    spanning: overview,
    queryClient,
    rest: "integrations/@acme/crm",
    search: "?section=authentication#configuration",
  });
}

const NONE_TEXT = settingsT("integration.auth.none").replace(/'/g, "&#x27;");
/** The Authentification opens: what it holds is drawn, not the role's refusal. */
const GROUP = NONE_TEXT;
const HINT = 'data-testid="activation-hint"';
const ACTIVATE = 'data-testid="detail-activate-btn"';
const NONE = NONE_TEXT;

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

// The tools: decided by the organization on the package's sheet. A space reads them, and whoever
// configures the integration there withdraws an allowed one; « Tous les espaces » reads the
// organization's verdict and the spaces withdrawing a tool.
describe("an integration's tools in its Configuration", () => {
  const STATUS = 'data-testid="tool-status-search"';
  // « Retirer de cet espace » sits in the row's menu.
  const WITHDRAW = 'aria-label="Actions pour fetch"';
  const CALLOUT = 'data-testid="tool-space-callout"';

  function tools(overview: boolean, workingGrants: string[], spaceIds = ["spc_a", "spc_b"]) {
    const queryClient = memberSpaceClient([
      testSpace("spc_a", ["integrations:read", ...workingGrants], "Studio"),
      testSpace("spc_b", ["integrations:read", "integrations:configure"], "Coffre"),
    ]);
    queryClient.setQueryData(
      $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/tool-policy/space-blocks", {
        params: { path: { scope: "@acme", name: "crm" }, header: { "X-Org-Id": TEST_ORG.id } },
      }).queryKey,
      SPACE_BLOCKS,
    );
    return renderInSpace(<Settings spaceIds={spaceIds} active remote />, {
      spanning: overview,
      queryClient,
      rest: "integrations/@acme/crm",
      search: "?section=tools#configuration",
    });
  }

  it("shows the space's tools, approving nothing, and the switch to whoever configures it here", () => {
    const html = tools(false, ["integrations:configure"]);
    expect(html).toContain(STATUS);
    expect(html).toContain(CALLOUT);
    expect(html).toContain(WITHDRAW);
    expect(html).not.toContain('data-testid="tool-review-notice"');
  });

  it("is read by a member who does not configure it, without the switch", () => {
    const html = tools(false, []);
    expect(html).toContain(STATUS);
    expect(html).not.toContain(WITHDRAW);
  });

  it("reads in « Tous les espaces » the organization's verdict and the spaces withdrawing a tool, deciding nothing", () => {
    const html = tools(true, ["integrations:configure"]);
    expect(html).toContain(CALLOUT);
    // The organization's status: « search » waits for it, whatever a space did.
    expect(html).toContain('data-testid="tool-status-search"');
    expect(html).toContain(settingsT("levelOverrides.toolBlockedIn", { count: 2 }));
    // Nothing is decided or withdrawn here.
    expect(html).not.toContain(WITHDRAW);
    expect(html).not.toContain('data-testid="tool-available-fetch"');
  });
});
