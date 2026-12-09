// SPDX-License-Identifier: Apache-2.0

/**
 * Paramètres › Règles de connexion: who may create connections is the integration's
 * `block_user_connections` switch alone (an enforced space default does not lock it), beside the
 * permission sets, the space default and the per-agent exceptions. A block the organization set
 * holds in the space; in « Tous les espaces » the switch is the organization's, and the default
 * and the exceptions are only said to be set in each space, with a pill counting the spaces that
 * block on their own while the organization does not.
 */

import { describe, expect, it } from "bun:test";
import type { ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { AccessRulesSection } = await import("../access-rules-section.tsx");
const { renderInSpace } = await import("../../../test/space-context.ts");
const { $api } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ORG_ID = "org_a";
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
  }: {
    overview?: boolean;
    blockedByOrganization?: boolean;
    permissions?: string[];
    /** The organization read's spaces blocking on their own. */
    blockingSpaces?: { id: string; name: string; value: unknown; can_reset: boolean }[];
  } = {},
): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryOnMount: false } } });
  const space = (id: string, isDefault: boolean) => ({
    object: "space",
    id,
    orgId: ORG_ID,
    name: id,
    icon: null,
    color: null,
    isDefault,
    settings: {},
    visibility: "open",
    default_role: "viewer",
    personal: false,
    access: "member",
    role: null,
    permissions,
    created_by: null,
    createdAt: "2026-09-05T10:00:00Z",
    updatedAt: "2026-09-05T10:00:00Z",
  });
  // Two spaces: « Tous les espaces » is offered only across several.
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": ORG_ID } } })
      .queryKey,
    { object: "list", data: [space(SPACE_ID, true), space("spc_b", false)], hasMore: false },
  );
  // An ENFORCED default: it governs which connections run, not who may create one.
  queryClient.setQueryData(
    $api.queryOptions("get", "/api/integrations/{packageId}/default", {
      params: {
        path: { packageId: INTEGRATION },
        header: { "X-Org-Id": ORG_ID, "X-Space-Id": SPACE_ID },
      },
    }).queryKey,
    { integration_id: INTEGRATION, connection_ids: ["conn_1"], enforce: true },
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
      generation_config: null,
      proxyId: null,
      run_size: null,
      values: {},
      block_user_connections: blockedByOrganization,
      overrides: {
        model: [],
        proxy: [],
        run_size: [],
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
      scopeSets={scopeSets}
    />,
    { overview, queryClient, orgId: ORG_ID, spaceId: SPACE_ID },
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
      'data-testid="org-default-section"',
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
      `<p class="text-sm" aria-labelledby="account-creation-label" data-testid="block-user-connections-toggle">${t("integration.admin.creation.members")}</p>`,
    );
  });
});

describe("the connection rules of each space", () => {
  it("are one sentence in « Tous les espaces »: no default, no exceptions to pick", () => {
    const html = renderSection(false, undefined, { overview: true });
    expect(html).toContain(t("integration.config.connectionRulesPerSpace"));
    expect(html).not.toContain('data-testid="org-default-section"');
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
