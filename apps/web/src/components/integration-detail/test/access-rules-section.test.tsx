// SPDX-License-Identifier: Apache-2.0

/**
 * Paramètres › Règles de connexion: who may create connections is the integration's
 * `block_user_connections` switch alone (an enforced space default does not lock it), beside the
 * permission sets, the default connections and the per-agent exceptions. A block the organization
 * set holds in the space; in « Tous les espaces » the switch and the default are the
 * organization's, the exceptions only said to be set in each agent's settings, with a pill
 * counting the spaces that block on their own while the organization does not.
 */

import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { AccessRulesSection } = await import("../access-rules-section.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ORG_ID = "org_1";
const SPACE_ID = "spc_a";
const INTEGRATION = "@acme/gmail";

function renderSection(
  blocked: boolean,
  scopeSets?: ReactNode,
  {
    overview = false,
    blockedByOrganization = false,
    permissions = ["integrations:read", "integrations:configure"],
    blockingSpaces = [],
    broader,
    refusedByOrganization = false,
    refusingSpaces = [],
  }: {
    overview?: boolean;
    blockedByOrganization?: boolean;
    permissions?: string[];
    /** The organization read's spaces blocking on their own. */
    blockingSpaces?: { id: string; name: string; value: unknown; can_reset: boolean }[];
    broader?: { refused: boolean; refusedByOrganization: boolean };
    refusedByOrganization?: boolean;
    refusingSpaces?: { id: string; name: string; value: unknown; can_reset: boolean }[];
  } = {},
): string {
  // Two spaces: « Tous les espaces » is offered only across several.
  const queryClient = memberSpaceClient([
    testSpace(SPACE_ID, permissions),
    testSpace("spc_b", permissions),
  ]);
  // An ENFORCED default: it governs which connections run, not who may create one.
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}/default", {
      params: {
        path: { packageId: INTEGRATION },
        header: { "X-Org-Id": ORG_ID, "X-Space-Id": SPACE_ID },
      },
    }).queryKey,
    {
      integration_package_id: INTEGRATION,
      connection_ids: ["conn_1"],
      enforce: true,
      level: "space",
    },
  );
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/default", {
      params: { path: { scope: "@acme", name: "gmail" }, header: { "X-Org-Id": ORG_ID } },
    }).queryKey,
    { connection_ids: null, enforce: false, overrides: [], connections: [] },
  );
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/org-packages/{scope}/{name}/settings", {
      params: {
        path: { scope: "@acme", name: "gmail" },
        header: { "X-Org-Id": ORG_ID },
      },
    }).queryKey,
    {
      packageId: INTEGRATION,
      modelId: null,
      generation: null,
      run_size: null,
      values: {},
      block_user_connections: blockedByOrganization,
      refuse_broader_connections: refusedByOrganization,
      overrides: {
        model: [],
        run_size: [],
        refuse_broader_connections: refusingSpaces,
        block_user_connections: blockingSpaces,
        values: {},
      },
    },
  );
  return renderInSpace(
    <AccessRulesSection
      packageId={INTEGRATION}
      blocked={blocked}
      blockedByOrganization={blockedByOrganization}
      broader={broader}
      scopeSets={scopeSets}
    />,
    { spanning: overview, queryClient, orgId: ORG_ID, spaceId: SPACE_ID },
  );
}

const TOGGLE = /<button[^>]*data-testid="block-user-connections-toggle"[^>]*>/;
const t = (key: string) => i18nModule.default.t(key, { ns: "settings" });

describe("who may create connections", () => {
  it("stays editable under an enforced space default", () => {
    for (const blocked of [false, true]) {
      const toggle = renderSection(blocked).match(TOGGLE)?.[0];
      expect(toggle).toBeDefined();
      expect(toggle).not.toContain(' disabled=""');
      expect(toggle).not.toContain("data-disabled");
    }
  });

  it("holds the toggle, the permission sets, the space default and the per-agent exceptions, in that order", () => {
    const html = renderSection(false, <div data-testid="scope-sets-slot" />);
    const order = [
      'data-testid="block-user-connections-section"',
      'data-testid="scope-sets-slot"',
      'data-testid="integration-default-section"',
      'data-testid="pin-management-section"',
    ].map((marker) => html.indexOf(marker));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("an organization's block", () => {
  it("holds in the space: the control reads « Imposé par l’organisation », disabled", () => {
    const html = renderSection(true, undefined, { blockedByOrganization: true });
    const toggle = html.match(TOGGLE)?.[0];
    expect(toggle).toContain(' disabled=""');
    expect(html).toContain(t("integration.admin.creation.organization"));
    // The reason, tied to the control.
    expect(toggle).toContain('aria-describedby="account-creation-imposed"');
    expect(html).toContain(
      `id="account-creation-imposed" class="text-muted-foreground mt-1.5 text-xs">${t("integration.admin.creation.organizationHint")}`,
    );
  });

  it("is what « Tous les espaces » edits, for whoever sets the organization's level", () => {
    const html = renderSection(false, undefined, {
      overview: true,
      blockedByOrganization: true,
      permissions: ["integrations:read", "org-integrations:configure"],
    });
    const toggle = html.match(TOGGLE)?.[0];
    expect(toggle).toBeDefined();
    expect(toggle).not.toContain(' disabled=""');
    expect(html).toContain(t("integration.admin.creation.admins"));
    expect(html).not.toContain(t("integration.admin.creation.organization"));
  });

  it("reads as text in « Tous les espaces » without the organization's right", () => {
    const html = renderSection(false, undefined, { overview: true });
    expect(html).not.toMatch(TOGGLE);
    expect(html).toContain(
      `<p role="group" aria-labelledby="account-creation-label" class="text-sm" data-testid="block-user-connections-toggle">${t("integration.admin.creation.members")}</p>`,
    );
  });
});

describe("the connection rules in « Tous les espaces »", () => {
  it("hold the organization's default, and one sentence sending the exceptions to each agent", () => {
    const html = renderSection(false, undefined, { overview: true });
    expect(html).toContain('data-testid="integration-default-section"');
    expect(html).toContain(t("integration.config.agentConnectionsInAgentSettings"));
    expect(html).not.toContain('data-testid="pin-management-section"');
  });
});

describe("the spaces blocking on their own, in « Tous les espaces »", () => {
  const NOTE = 'data-testid="block-user-connections-note"';
  const PILL = /<button[^>]*data-testid="overrides-pill"[^>]*>.*?<\/button>/;
  const VENTES = { id: "spc_v", name: "Ventes", value: true, can_reset: true };
  const MARKETING = { id: "spc_m", name: "Marketing", value: true, can_reset: false };
  const ORG_CONFIGURES = ["integrations:read", "org-integrations:configure"];

  it("are counted in a pill while the organization does not block, in the singular or the plural", () => {
    expect(
      renderSection(false, undefined, {
        overview: true,
        permissions: ORG_CONFIGURES,
        blockingSpaces: [VENTES],
      }).match(PILL)?.[0],
    ).toContain("Réservé aux administrateurs dans 1 espace<");
    expect(
      renderSection(false, undefined, {
        overview: true,
        blockingSpaces: [VENTES, MARKETING],
      }).match(PILL)?.[0],
    ).toContain("Réservé aux administrateurs dans 2 espaces");
  });

  it("are not counted once the organization blocks: their own flag no longer counts", () => {
    const html = renderSection(false, undefined, {
      overview: true,
      permissions: ORG_CONFIGURES,
      blockedByOrganization: true,
      blockingSpaces: [VENTES],
    });
    expect(html).not.toContain(NOTE);
  });

  it("draw nothing when no space blocks, nor in a space", () => {
    expect(renderSection(false, undefined, { overview: true })).not.toContain(NOTE);
    expect(renderSection(false, undefined, { blockingSpaces: [VENTES] })).not.toContain(NOTE);
  });
});

describe("connections broader than the agent", () => {
  const TOGGLE_BROADER = /<button[^>]*data-testid="refuse-broader-connections-toggle"[^>]*>/;
  const OPEN = { refused: false, refusedByOrganization: false };
  const ORG_CONFIGURES = ["integrations:read", "org-integrations:configure"];

  it("has no setting where nothing can be judged", () => {
    for (const overview of [false, true]) {
      expect(renderSection(false, undefined, { overview })).not.toContain("refuse-broader");
    }
  });

  it("follows who may create connections, allowed or refused, with its hint", () => {
    const html = renderSection(false, undefined, { broader: OPEN });
    expect(html.indexOf("refuse-broader-connections-section")).toBeGreaterThan(
      html.indexOf("block-user-connections-section"),
    );
    expect(html).toContain(t("integration.admin.broader.title"));
    expect(html).toContain(t("integration.admin.broader.allowed"));
    expect(html.match(TOGGLE_BROADER)?.[0]).toContain(
      'aria-describedby="broader-connections-hint"',
    );
  });

  it("reads « Imposé par l’organisation », disabled, under an organization's refusal", () => {
    const html = renderSection(false, undefined, {
      broader: { refused: false, refusedByOrganization: true },
    });
    expect(html.match(TOGGLE_BROADER)?.[0]).toContain(' disabled=""');
    expect(html).toContain('id="broader-connections-imposed"');
  });

  it("is the organization's in « Tous les espaces », counting the spaces refusing on their own", () => {
    const space = { id: "spc_v", name: "Ventes", value: true, can_reset: true };
    const open = renderSection(false, undefined, {
      overview: true,
      permissions: ORG_CONFIGURES,
      broader: OPEN,
      refusingSpaces: [space],
    });
    expect(open).toContain('data-testid="refuse-broader-connections-note"');
    expect(open).toContain("Refusées dans 1 espace<");
    const refused = renderSection(false, undefined, {
      overview: true,
      permissions: ORG_CONFIGURES,
      broader: OPEN,
      refusedByOrganization: true,
      refusingSpaces: [space],
    });
    expect(refused).toContain(t("integration.admin.broader.refused"));
    expect(refused).not.toContain('data-testid="refuse-broader-connections-note"');
  });
});
