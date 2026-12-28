// SPDX-License-Identifier: Apache-2.0

/**
 * The recovery modal of a refused launch. Its dialog chrome is a
 * portal, which renders nothing without a DOM, so a row is rendered through
 * `MissingRow`; the Re-run button's state is `retryDecision`, tested with its module.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { QueryClient } from "@tanstack/react-query";
import { $api, type components } from "../../api/client.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { TEST_ORG, renderInSpace } from "../../test/space-context.ts";
import { MissingRow } from "../missing-connections-modal.tsx";
import {
  onlyAwaitingActivation,
  retryDecision,
  stillActivated,
  type MissingIntegrationFieldError,
} from "../../lib/connection-choice.ts";
import { refusalMessage } from "../../lib/mutation-error.ts";

await i18nReady;
await i18n.changeLanguage("fr");
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

type Resolution = components["schemas"]["IntegrationAgentResolution"];

const INTEGRATION = "@acme/slack";
const AGENT = "@acme/ops";
const WEB = "11111111-1111-4111-8111-111111111111";

type Code = MissingIntegrationFieldError["code"];

const fieldError = (code: Code): MissingIntegrationFieldError => ({
  field: `integrations.${INTEGRATION}`,
  code,
  message: code,
});

function resolution(overrides: Partial<Resolution>): Resolution {
  return {
    source: null,
    level: null,
    error_code: null,
    warning: null,
    resolved_connection_ids: [],
    resolved_missing_scopes: [],
    admin_pinned_connection_ids: null,
    member_pinned_connection_ids: null,
    org_default_connection_ids: null,
    org_default_enforced: false,
    additional_connections_allowed: false,
    can_add_connection: true,
    candidates: [],
    ...overrides,
  };
}

const ORG = TEST_ORG.id;

const readinessKey = (version?: string, spaceId?: string) =>
  $api.queryOptions("get", "/api/agents/{scope}/{name}/connection-readiness", {
    params: {
      path: { scope: "@acme", name: "ops" },
      ...(version ? { query: { version } } : {}),
      header: { "X-Org-Id": ORG, "X-Space-Id": spaceId },
    },
  }).queryKey;

const readiness = (res: Resolution, runBlocking: boolean, connectionRequired = true) => ({
  blocks_run: runBlocking,
  errors: [],
  integrations: [
    {
      integration_package_id: INTEGRATION,
      required: false,
      run_blocking: runBlocking,
      connection_required: connectionRequired,
      inert: false,
      resolution: res,
    },
  ],
});

type Warning = NonNullable<Resolution["warning"]>;
const warning = (code: Warning["code"], over: Partial<Warning> = {}): Warning => ({
  field: `integrations.${INTEGRATION}`,
  code,
  message: code,
  ...over,
});

const UNBOUND = resolution({ warning: warning("not_connected") });
const BLOCKED = resolution({ error_code: "must_choose_connection" });
const label = (key: string) => i18n.t(`agents:${key}`);

/** The row on the agent's page: in `space`, or in « Tous les espaces » with no read space. */
const inRow = (node: ReactElement, queryClient: QueryClient, space?: string) =>
  renderInSpace(node, { queryClient, spanning: !space, spaceId: space ?? null, rest: "agents" });

function renderRow(
  qc: QueryClient,
  version?: string,
  code: Code = "must_choose_connection",
  space?: string,
): string {
  return inRow(
    <MissingRow
      err={fieldError(code)}
      agentPackageId={AGENT}
      version={version}
      integrationEntries={undefined}
    />,
    qc,
    space,
  );
}

describe("MissingRow", () => {
  it("reads the verdict of the version the refused launch ran, not the draft's", () => {
    const qc = new QueryClient();
    qc.setQueryData(readinessKey(), readiness(BLOCKED, true));
    qc.setQueryData(readinessKey("published"), readiness(UNBOUND, false));
    const refusal = refusalMessage(fieldError("must_choose_connection"))!;
    const published = renderRow(qc, "published");
    expect(published).toContain(label("detail.integrationUnbound"));
    expect(published).not.toContain(refusal);
    // Control: the draft still blocks, so its row keeps the refusal.
    const draft = renderRow(qc);
    expect(draft).toContain(refusal);
    expect(draft).not.toContain(label("detail.integrationUnbound"));
  });

  it("keeps the resolver's own message for an item code this build has no sentence for", () => {
    const html = inRow(
      <MissingRow
        err={{
          field: `integrations.${INTEGRATION}`,
          code: "code_from_a_newer_server" as Code,
          message: "The resolver explains this one.",
        }}
        agentPackageId={AGENT}
        version={undefined}
        integrationEntries={undefined}
      />,
      new QueryClient(),
    );
    expect(html).toContain("The resolver explains this one.");
  });

  it("names why an optional integration runs without, ahead of the resolved header", () => {
    const qc = new QueryClient();
    qc.setQueryData(
      readinessKey(),
      readiness(
        resolution({
          warning: warning("integration_unbound", { source: "member_pin" }),
          member_pinned_connection_ids: [],
        }),
        false,
      ),
    );
    const html = renderRow(qc);
    expect(html).toContain(
      i18n.t("agents:detail.integrationUnboundNoneBy", {
        by: label("noneChosenBy.memberPin"),
      }),
    );
    expect(html).not.toContain(label("missingConnections.resolved"));
  });

  it("says resolved once the integration binds", () => {
    const qc = new QueryClient();
    qc.setQueryData(
      readinessKey(),
      readiness(resolution({ resolved_connection_ids: [WEB] }), false),
    );
    expect(renderRow(qc)).toContain(label("missingConnections.resolved"));
    // In place of the one that was chosen: the row does not pass it for the same.
    for (const code of ["override_connection_unavailable", "override_outranked"] as const) {
      const replaced = renderRow(qc, undefined, code);
      expect(replaced).not.toContain(label("missingConnections.resolved"));
      expect(replaced).toContain(label("missingConnections.replaced"));
    }
  });

  it("embeds the picker of the member's pin, as the Connexions tab does", () => {
    const SPACE = "spc_1";
    const scope = { "X-Org-Id": ORG, "X-Space-Id": SPACE };
    const qc = new QueryClient();
    // The row's reads gate on `integrations:read`, granted here in the current space.
    const spacesKey = $api.queryOptions("get", "/api/spaces", {
      params: { header: { "X-Org-Id": ORG } },
    }).queryKey;
    qc.setQueryData(spacesKey, {
      object: "list",
      data: [{ id: SPACE, permissions: ["integrations:read"] }],
      hasMore: false,
    });
    const detailKey = $api.queryOptions("get", "/api/integrations/{packageId}", {
      params: { path: { packageId: INTEGRATION }, header: scope },
    }).queryKey;
    qc.setQueryData(detailKey, {
      display_name: "Slack",
      icon: null,
      manifest: { display_name: "Slack", auths: { primary: { type: "custom" } } },
      auths: [],
    });
    qc.setQueryData(
      readinessKey(undefined, SPACE),
      readiness(
        resolution({
          source: "member_pin",
          resolved_connection_ids: [WEB],
          member_pinned_connection_ids: [WEB],
          candidates: [
            {
              id: WEB,
              auth_key: "primary",
              account_id: "root@web",
              label: "compte-web",
              owner_user_id: "usr_me",
              owner_end_user_id: null,
              owner_name: "Moi",
              scopes_granted: [],
              scope: "org",
              spaceId: null,
              shared_here: false,
              shared_space_ids: [],
              origin_space_id: null,
              needs_reconnection: false,
              missing_scopes: [],
              scope_fit: "unjudged",
              extra_scopes: [],
              refused_broader: false,
              is_own: true,
              allowed_actions: [],
            },
          ],
        }),
        false,
      ),
    );
    const html = renderRow(qc, undefined, undefined, SPACE);
    expect(html).toContain(`data-testid="member-picker-${INTEGRATION}"`);
    // The trigger names the stored pin as a pick; an override picker, unset, marks it the default.
    expect(html).toContain("compte-web");
    expect(html).not.toContain(label("detail.integrationMemberPicker.defaultBadge"));
  });
  it("names a refused broader connection and its extra scopes (excess_scopes)", () => {
    const SPACE = "spc_1";
    const scope = { "X-Org-Id": ORG, "X-Space-Id": SPACE };
    const qc = new QueryClient();
    qc.setQueryData(
      $api.queryOptions("get", "/api/spaces", { params: { header: { "X-Org-Id": ORG } } }).queryKey,
      { object: "list", data: [{ id: SPACE, permissions: ["integrations:read"] }], hasMore: false },
    );
    qc.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}", {
        params: { path: { packageId: INTEGRATION }, header: scope },
      }).queryKey,
      {
        manifest: {
          display_name: "Slack",
          auths: {
            primary: { type: "oauth2", scope_catalog: [{ value: "send", label: "Envoyer" }] },
          },
        },
        auths: [],
      },
    );
    qc.setQueryData(
      readinessKey(undefined, SPACE),
      readiness(
        resolution({
          source: "member_pin",
          error_code: "excess_scopes",
          resolved_connection_ids: [WEB],
          member_pinned_connection_ids: [WEB],
          candidates: [
            {
              id: WEB,
              auth_key: "primary",
              account_id: "root@web",
              label: "compte-web",
              owner_user_id: "usr_me",
              owner_end_user_id: null,
              owner_name: "Moi",
              scopes_granted: ["send"],
              scope: "org",
              spaceId: null,
              shared_here: false,
              shared_space_ids: [],
              origin_space_id: null,
              needs_reconnection: false,
              missing_scopes: [],
              scope_fit: "broader",
              extra_scopes: ["send"],
              refused_broader: true,
              is_own: true,
              allowed_actions: [],
            },
          ],
        }),
        true,
      ),
    );
    const html = renderRow(qc, undefined, "excess_scopes", SPACE);
    expect(html).toContain(refusalMessage(fieldError("excess_scopes"))!);
    expect(html).toContain(`member-pick-excess-warning-${WEB}`);
    expect(html).toContain(
      i18n.t("agents:detail.integrationMemberPicker.excessScopesLine", {
        name: "compte-web",
        scopes: "Envoyer",
      }),
    );
  });

  describe("integration_not_active", () => {
    const SPACE = "spc_1";
    const RAW = "activate it with POST /api/spaces/spc_1/packages";
    const inactive = (): MissingIntegrationFieldError => ({
      ...fieldError("integration_not_active"),
      message: RAW,
    });
    const libraryKey = () =>
      $api.queryOptions("get", "/api/spaces/{id}/library", {
        params: { path: { id: SPACE }, header: { "X-Org-Id": ORG } },
      }).queryKey;
    const libraryWith = (activate: "allowed" | "forbidden") =>
      ({
        packages: {
          integration: [
            {
              id: INTEGRATION,
              allowed_actions: [],
              placements: [],
              activation: [{ spaceId: SPACE, activate, deactivate: "forbidden" }],
            },
          ],
        },
      }) as never;

    function renderInactive(activate: "allowed" | "forbidden"): string {
      const qc = new QueryClient();
      qc.setQueryData(libraryKey(), libraryWith(activate));
      return inRow(
        <MissingRow
          err={inactive()}
          agentPackageId={AGENT}
          version={undefined}
          integrationEntries={undefined}
        />,
        qc,
        SPACE,
      );
    }

    it("offers the activation to a caller who may, without the server's API remedy", () => {
      const html = renderInactive("allowed");
      expect(html).toContain(`data-testid="integration-activate-${INTEGRATION}"`);
      expect(html).toContain(label("detail.activate"));
      expect(html).not.toContain(i18n.t("common:library.cannotActivate"));
      expect(html).not.toContain(RAW);
    });

    it("offers the activation for a package homed elsewhere, from the org-wide library", () => {
      const qc = new QueryClient();
      qc.setQueryData(libraryKey(), { packages: { integration: [] } });
      qc.setQueryData(
        $api.queryOptions("get", "/api/library", { params: { header: { "X-Org-Id": ORG } } })
          .queryKey,
        libraryWith("allowed"),
      );
      const html = inRow(
        <MissingRow
          err={inactive()}
          agentPackageId={AGENT}
          version={undefined}
          integrationEntries={undefined}
        />,
        qc,
        SPACE,
      );
      expect(html).toContain(`data-testid="integration-activate-${INTEGRATION}"`);
    });

    it("follows the live verdict once activated: blocked keeps the row open, clear resolves it", () => {
      const renderActivated = (res: Resolution, blocking: boolean) => {
        const qc = new QueryClient();
        qc.setQueryData(readinessKey(), readiness(res, blocking));
        return inRow(
          <MissingRow
            err={inactive()}
            agentPackageId={AGENT}
            version={undefined}
            integrationEntries={undefined}
            activated
          />,
          qc,
        );
      };
      const blocked = renderActivated(BLOCKED, true);
      expect(blocked).not.toContain("integration-activate-");
      expect(blocked).not.toContain(label("missingConnections.resolved"));
      expect(blocked).not.toContain(label("missingConnections.activated"));
      expect(blocked).toContain(refusalMessage({ code: "must_choose_connection" })!);
      const clear = renderActivated(resolution({}), false);
      expect(clear).toContain(label("missingConnections.resolved"));
    });

    it("follows another member's activation and a later switch-off", () => {
      const errors = [inactive()];
      const here = new Set<string>();
      expect(stillActivated(errors, here, errors).size).toBe(0);
      expect(stillActivated(errors, here, [fieldError("not_connected")]).has(INTEGRATION)).toBe(
        true,
      );
      expect(stillActivated(errors, here, []).has(INTEGRATION)).toBe(true);
      expect(stillActivated(errors, new Set([INTEGRATION]), errors).size).toBe(0);
    });

    it("resolves an activated integration that needs no connection without a picker", () => {
      const qc = new QueryClient();
      const spacesKey = $api.queryOptions("get", "/api/spaces", {
        params: { header: { "X-Org-Id": ORG } },
      }).queryKey;
      qc.setQueryData(spacesKey, {
        object: "list",
        data: [{ id: SPACE, permissions: ["integrations:read"] }],
        hasMore: false,
      });
      qc.setQueryData(readinessKey(undefined, SPACE), readiness(resolution({}), false, false));
      const html = inRow(
        <MissingRow
          err={inactive()}
          agentPackageId={AGENT}
          version={undefined}
          integrationEntries={undefined}
          activated
        />,
        qc,
        SPACE,
      );
      expect(html).toContain(label("missingConnections.resolved"));
      expect(html).not.toContain(`data-testid="member-picker-${INTEGRATION}"`);
    });

    it("holds the re-run while the verdict still blocks the activated integration", () => {
      const errors = [inactive()];
      const activated = new Set([INTEGRATION]);
      expect(retryDecision(errors, false, [INTEGRATION], activated).canRetry).toBe(false);
      expect(retryDecision(errors, false, [], activated)).toEqual({
        showRetry: true,
        canRetry: true,
      });
      expect(retryDecision(errors, false, []).showRetry).toBe(false);
    });

    it("keeps the inactive intro only while a row is still un-activated", () => {
      const errors = [inactive()];
      expect(onlyAwaitingActivation(errors, new Set())).toBe(true);
      expect(onlyAwaitingActivation(errors, new Set([INTEGRATION]))).toBe(false);
      expect(onlyAwaitingActivation([fieldError("not_connected")], new Set())).toBe(false);
    });

    it("drops 'activated' once a fresh 409 refuses the integration for another code", () => {
      const switchedOn = new Set([INTEGRATION]);
      expect(stillActivated([inactive()], switchedOn).has(INTEGRATION)).toBe(true);
      expect(stillActivated([fieldError("not_connected")], switchedOn).size).toBe(0);
    });

    it("explains the refusal on the disabled button for a caller without the right", () => {
      const html = renderInactive("forbidden");
      expect(html).toContain("disabled");
      expect(html).toContain(i18n.t("common:library.cannotActivate"));
      expect(html).not.toContain(RAW);
    });
  });
});
