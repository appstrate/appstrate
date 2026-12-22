// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's integration card against its readiness entry: a "Requise" badge
 * for an integration the agent requires (active or not), why a stored none
 * blocks the launch of a required one, and — for one the run starts without —
 * why: switched off in the space, a pin to none (whose), connections on another
 * auth method, only other members' shared connections, or nothing usable. Switched off reads as blocking only
 * for a required integration.
 */

import { describe, expect, it, spyOn } from "bun:test";
import type { ReactElement, ReactNode } from "react";
import type { ApiAccess } from "@appstrate/core/api-access";
import { QueryClient } from "@tanstack/react-query";
import type { ListedIntegrationPin } from "../../hooks/use-integrations";
import type { components } from "../../api/schema";
import type { EditorPin } from "../integration-detail/pin-editor.tsx";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { AgentIntegrationsBlock, ApiAccessDetails } =
  await import("../package-detail/agent-integrations-block.tsx");
const { bindsConnection } = await import("../package-detail/binds-connection.ts");
const { pinRowActions } = await import("../package-detail/pin-row-actions.ts");
const { PinFormFields, PinFormModal } = await import("../integration-detail/pin-editor.tsx");
const { OrganizationPinNote, OrganizationPinSummary } =
  await import("../package-detail/organization-pin.tsx");
const { IntegrationOverridesPill } =
  await import("../integration-detail/integration-overrides-pill.tsx");
const { pinResetConsequence } = await import("../../lib/admin-pin-payload.ts");
const { useOrgPinEditor, useSpacePinEditor } =
  await import("../integration-detail/use-pin-editor.tsx");
const { $api, client } = await import("../../api/client.ts");
const { useDeleteAdminPin, useUpsertAdminPin } = await import("../../hooks/use-integrations.ts");
const { AMBER_TEXT } = await import("../integration-connect/connection-picker-states.tsx");
const { ACROSS_SPACES, packageKeys } = await import("../../lib/query-keys.ts");
const { render, renderInOrganization } = await import("../../test/render.tsx");
const { renderInSpace } = await import("../../test/space-context.ts");
const { findElement } = await import("../../test/testid-walker.tsx");
const i18nModule = await import("../../i18n.ts");
const { ApiError } = await import("../../api/errors.ts");
const { errorMessage } = await import("../../lib/mutation-error.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");
const i18n = i18nModule.default;

type Resolution = components["schemas"]["IntegrationAgentResolution"];
type Candidate = Resolution["candidates"][number];

const GMAIL = "@acme/gmail";
const AGENT = "@acme/mailer";
const header = { "X-Org-Id": undefined, "X-Space-Id": undefined };

function candidate(isOwn: boolean): Candidate {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    auth_key: "oauth",
    account_id: "team@acme.test",
    label: "Équipe",
    owner_user_id: isOwn ? "usr_me" : "usr_other",
    owner_end_user_id: null,
    owner_name: isOwn ? "Moi" : "Bob",
    scopes_granted: [],
    scope: "org",
    spaceId: null,
    // A colleague's row is read as shared (or not) into the space this request is made from.
    shared_here: !isOwn,
    ...(isOwn && { shared_space_ids: [] }),
    origin_space_id: null,
    needs_reconnection: false,
    missing_scopes: [],
    scope_fit: "unjudged",
    extra_scopes: [],
    is_own: isOwn,
    allowed_actions: [],
  };
}

type Warning = NonNullable<Resolution["warning"]>;

function warning(code: Warning["code"], over: Partial<Warning> = {}): Warning {
  return { field: `integrations.${GMAIL}`, code, message: "server prose", ...over };
}

/** Nothing binds and nothing refuses: the run starts without Gmail. */
function unbound(over: Partial<Resolution> = {}): Resolution {
  return {
    source: null,
    level: null,
    error_code: null,
    warning: warning("not_connected"),
    resolved_connection_ids: [],
    resolved_missing_scopes: [],
    admin_pinned_connection_ids: null,
    member_pinned_connection_ids: null,
    org_default_connection_ids: null,
    org_default_enforced: false,
    additional_connections_allowed: false,
    can_add_connection: true,
    candidates: [],
    ...over,
  };
}

function renderCard(
  resolution: Resolution,
  entry: {
    required?: boolean;
    blocking?: boolean;
    active?: boolean;
    absent?: boolean;
    connectionRequired?: boolean;
    /** The manifest declares no auths (AFPS §7.2). */
    noAuths?: boolean;
    apiAccess?: ApiAccess;
    /** Seeds the picker's own detail read, so the cell draws past its skeleton. */
    pickerDetail?: boolean;
  } = {},
): string {
  const qc = new QueryClient();
  if (entry.pickerDetail) {
    qc.setQueryData(
      $api.queryOptions("get", "/api/integrations/{packageId}", {
        params: { path: { packageId: GMAIL }, header },
      }).queryKey,
      {
        manifest: { display_name: "Gmail", auths: { oauth: { type: "oauth2" } } },
        auths: [],
        refuse_broader_connections: false,
        organization: { refuse_broader_connections: false },
      },
    );
  }
  qc.setQueryData(
    ["get", "/api/integrations", "by-id", header["X-Org-Id"], header["X-Space-Id"], [GMAIL]],
    [
      {
        id: GMAIL,
        manifest: {
          display_name: "Gmail",
          ...(!entry.noAuths && { auths: { oauth: { type: "oauth2" } } }),
        },
        auths: [],
        active: entry.active ?? true,
        refuse_broader_connections: false,
        organization: { refuse_broader_connections: false },
      },
    ],
  );
  qc.setQueryData(
    $api.queryOptions("get", "/api/agents/{scope}/{name}/connection-readiness", {
      params: { path: { scope: "@acme", name: "mailer" }, header },
    }).queryKey,
    {
      blocks_run: entry.blocking ?? false,
      errors: [],
      integrations: entry.absent
        ? []
        : [
            {
              integration_package_id: GMAIL,
              required: entry.required ?? false,
              run_blocking: entry.blocking ?? false,
              inert: false,
              connection_required: entry.connectionRequired ?? true,
              resolution,
            },
          ],
    },
  );
  // The drawn picker links to the integration's page: its address must name an organization.
  return (entry.pickerDetail ? renderInOrganization : render)(
    <AgentIntegrationsBlock
      entries={[
        {
          id: GMAIL,
          version: "1.0.0",
          tools: undefined,
          scopes: undefined,
          required: entry.required ?? false,
          api_access: entry.apiAccess,
        },
      ]}
      agentPackageId={AGENT}
      empty={EMPTY}
    />,
    { queryClient: qc },
  );
}

const EMPTY = <p data-testid="no-connectable-integration" />;

const label = (key: string, options: Record<string, string> = {}) =>
  i18n.t(`agents:detail.${key}`, options);
const by = (key: string) => ({ by: i18n.t(`agents:noneChosenBy.${key}`) });

describe("AgentIntegrationsBlock — required", () => {
  it("badges an integration the agent requires, and only that one", () => {
    const blocked = renderCard(
      unbound({ error_code: "required_integration_unbound", warning: null }),
      {
        required: true,
        blocking: true,
      },
    );
    expect(blocked).toContain(`integration-required-${GMAIL}`);
    expect(blocked).toContain(label("integrationRequiredBadge"));
    // A refused run is no unbound state: the picker's warning says it.
    expect(blocked).not.toContain(label("integrationUnbound"));
    expect(renderCard(unbound())).not.toContain(`integration-required-${GMAIL}`);
  });

  it("badges a required integration switched off in the space, too", () => {
    const html = renderCard(unbound(), { active: false, required: true, blocking: true });
    expect(html).toContain(`integration-activate-${GMAIL}`);
    expect(html).toContain(`integration-required-${GMAIL}`);
    expect(renderCard(unbound(), { active: false })).not.toContain(`integration-required-${GMAIL}`);
  });

  it("explains a stored none on a required integration: the launch is blocked, and whose choice", () => {
    const refused = { error_code: "required_integration_unbound" as const, warning: null };
    const required = { required: true, blocking: true };
    const admin = renderCard(unbound({ ...refused, source: "admin_pin" }), required);
    expect(admin).toContain(label("integrationRequiredNoneBy", by("adminPin")));
    // The note under the picker takes the picker's warning tone.
    expect(admin).toContain(`${AMBER_TEXT} mt-1`);
    expect(admin).not.toContain(label("integrationUnboundNoneBy", by("adminPin")));
    expect(admin).toContain(`member-picker-${GMAIL}`);

    const member = renderCard(unbound({ ...refused, source: "member_pin" }), required);
    expect(member).toContain(label("integrationRequiredNoneBy", by("memberPin")));
    expect(member).toContain(`${AMBER_TEXT} mt-1`);
    expect(member).toContain(`member-picker-${GMAIL}`);
  });
});

describe("AgentIntegrationsBlock — why the run starts without it", () => {
  it("nothing usable: not connected", () => {
    const html = renderCard(unbound());
    expect(html).toContain(label("integrationUnbound"));
    expect(html).toContain(`member-picker-${GMAIL}`);
  });

  it("switched off in the space: the activation card, no picker", () => {
    const html = renderCard(unbound({ warning: warning("integration_not_active") }));
    expect(html).toContain(label("integrationUnboundInactive"));
    expect(html).toContain(`integration-activate-${GMAIL}`);
    expect(html).not.toContain(`member-picker-${GMAIL}`);
    expect(html).not.toContain(label("integrationUnbound"));
  });

  it("off in the space per its detail: blocking only when the agent requires it", () => {
    const optional = renderCard(unbound({ warning: warning("integration_not_active") }), {
      active: false,
    });
    expect(optional).toContain(label("integrationUnboundInactive"));
    expect(optional).not.toContain(label("integrationInactive"));
    expect(optional).not.toContain("text-destructive");
    expect(optional).toContain(`integration-activate-${GMAIL}`);

    const required = renderCard(unbound(), { active: false, required: true, blocking: true });
    expect(required).toContain(label("integrationInactive"));
    expect(required).toContain("text-destructive");
    expect(required).toContain(`integration-activate-${GMAIL}`);
  });

  it("a pin to none names whose choice it was, from the warning's source", () => {
    const admin = renderCard(
      unbound({ warning: warning("integration_unbound", { source: "admin_pin" }) }),
    );
    expect(admin).toContain(label("integrationUnboundNoneBy", by("adminPin")));
    expect(admin).not.toContain(label("integrationUnbound"));
    expect(admin).not.toContain(`${AMBER_TEXT} mt-1`);
    expect(
      renderCard(unbound({ warning: warning("integration_unbound", { source: "member_pin" }) })),
    ).toContain(label("integrationUnboundNoneBy", by("memberPin")));
  });

  it("only other members' shared connections: an invitation to pick one", () => {
    const html = renderCard(
      unbound({
        warning: warning("must_choose_connection"),
        candidates: [candidate(false)],
      }),
    );
    expect(html).toContain(label("integrationUnboundSharedOnly"));
    expect(html).not.toContain(label("integrationUnbound"));
  });

  it("connections on another auth method: the agent runs without them", () => {
    const html = renderCard(
      unbound({
        warning: warning("auth_key_mismatch", {
          required_auth_key: "oauth",
          available_auth_keys: ["pat"],
        }),
      }),
    );
    expect(html).toContain(label("integrationUnboundOtherAuth"));
    expect(html).not.toContain(label("integrationUnbound"));
  });

  it("says nothing of the kind while a connection binds", () => {
    const html = renderCard(
      unbound({
        source: "fallback_auto",
        warning: null,
        resolved_connection_ids: [candidate(true).id],
        candidates: [candidate(true)],
      }),
    );
    for (const key of [
      "integrationUnbound",
      "integrationUnboundNone",
      "integrationUnboundOtherAuth",
      "integrationUnboundSharedOnly",
      "integrationUnboundInactive",
    ]) {
      expect(html).not.toContain(label(key));
    }
  });
});

describe("AgentIntegrationsBlock — the integration's own detail does not land", () => {
  const detailKey = [
    "get",
    "/api/integrations",
    "by-id",
    header["X-Org-Id"],
    header["X-Space-Id"],
    [GMAIL],
  ];

  /** The detail query in `state`; none seeded is a read the actor may not run (disabled). */
  function renderWith(
    state: { error: Error } | { fetching: true } | { absent: true } | null,
  ): string {
    const qc = new QueryClient();
    if (state && "absent" in state) qc.setQueryData(detailKey, []);
    else if (state) {
      const query = qc.getQueryCache().build(qc, { queryKey: detailKey });
      query.setState(
        "error" in state
          ? { ...query.state, status: "error", error: state.error, fetchStatus: "idle" }
          : { ...query.state, fetchStatus: "fetching" },
      );
    }
    return render(
      <AgentIntegrationsBlock
        entries={[{ id: GMAIL, version: "1.0.0", tools: undefined, scopes: undefined }]}
        agentPackageId={AGENT}
        empty={EMPTY}
      />,
      { queryClient: qc },
    );
  }

  it("holds the cell's place while the detail is being fetched", () => {
    expect(renderWith({ fetching: true })).toContain("animate-pulse");
  });

  it("never waits on a read that does not run: the card shows without a picker", () => {
    const html = renderWith(null);
    expect(html).not.toContain("animate-pulse");
    expect(html).toContain(GMAIL);
    expect(html).not.toContain(`member-picker-${GMAIL}`);
  });

  it("offers activation when the scoped list omits an unplaced dependency", () => {
    const html = renderWith({ absent: true });
    expect(html).not.toContain("animate-pulse");
    expect(html).toContain(`integration-activate-${GMAIL}`);
  });

  it("names any other failure, in the warning tone, and claims no inactivity", () => {
    const failure = new ApiError("internal_error", "boom", 500);
    const html = renderWith({ error: failure });
    expect(html).not.toContain("animate-pulse");
    expect(html).not.toContain(`integration-activate-${GMAIL}`);
    expect(html).toContain(errorMessage(failure));
    expect(html).toContain(`${AMBER_TEXT} text-xs`);
  });
});

describe("AgentIntegrationsBlock — an integration declaring no auths (AFPS §7.2)", () => {
  it("has no row, and the block reads empty when it is the only one", () => {
    const html = renderCard(unbound({ warning: null }), {
      connectionRequired: false,
      noAuths: true,
    });
    expect(html).not.toContain(`integration-row-${GMAIL}`);
    expect(html).toContain('data-testid="no-connectable-integration"');
  });

  it("whose detail still names auths, offers no picker on the verdict and reads ready", () => {
    const html = renderCard(unbound({ warning: null }), {
      required: true,
      connectionRequired: false,
    });
    expect(html).toContain('data-testid="integration-no-connection"');
    expect(html).toContain(i18n.t("settings:integration.auth.none"));
    expect(html).toContain(label("connectionsTable.ready"));
    expect(html).not.toContain(`member-picker-${GMAIL}`);
  });
});

describe("AgentIntegrationsBlock — the list", () => {
  it("is one self-contained block per integration, under the list's accessible name", () => {
    const html = renderCard(unbound());
    expect(html).toContain(`aria-label="${label("connectionsTable.label")}"`);
    expect(html).toContain(`data-testid="integration-row-${GMAIL}"`);
    expect(html).toContain(label("connectionsTable.account"));
    expect(html).toContain(label("connectionsTable.unbound"));
    expect(html).not.toContain("<table");
  });

  it("claims no check in progress once the verdict answered without the integration", () => {
    const html = renderCard(unbound(), { absent: true });
    expect(html).not.toContain(`>${label("connectionsTable.checking")}<`);
    expect(html).toContain(">—<");
  });

  it("shows no status on a schedule's blocks", () => {
    const html = renderAs(["integrations:read"], { schedule: true });
    expect(html).toContain(`data-testid="integration-row-${GMAIL}"`);
    expect(html).toContain(label("connectionsTable.account"));
    for (const status of ["inactive", "checking", "required", "unbound", "ready"]) {
      expect(html).not.toContain(`>${label(`connectionsTable.${status}`)}<`);
    }
  });
});

// ─── The admin pin, from the agent's rows ──────────────────────────────────

const ORG = "org_a";
const SPACE = "spc_a";
const scoped = { "X-Org-Id": ORG, "X-Space-Id": SPACE };
const MENU = "Actions pour Gmail";
const ADMIN = ["integrations:read", "integrations:configure"];
const ORG_CONNECTION = {
  id: "11111111-1111-4111-8111-111111111111",
  label: "Équipe",
  owner_name: "Bob",
};

/** The organization's pin read of the agent for Gmail: none set unless `over` says so. */
function orgView(over: Record<string, unknown> = {}) {
  return {
    connection_ids: null,
    allow_additional_connections: false,
    overrides: [],
    connections: [ORG_CONNECTION],
    ...over,
  };
}

function adminPin(over: Partial<ListedIntegrationPin> = {}): ListedIntegrationPin {
  return {
    agent_package_id: AGENT,
    integration_package_id: GMAIL,
    connection_ids: [],
    allow_additional_connections: false,
    agent_active: true,
    level: "space",
    createdAt: "2026-10-17T10:00:00Z",
    updatedAt: "2026-10-17T10:00:00Z",
    organization: null,
    ...over,
  };
}

/** A read as seeded: its answer, a failure, or a fetch in flight. */
type Seeded =
  unknown[] | Record<string, unknown> | null | InstanceType<typeof ApiError> | "loading";

/** The agent's rows for a caller holding `permissions` in the space, its pins and agents read. */
function renderAs(
  permissions: string[],
  opts: {
    schedule?: boolean;
    active?: boolean;
    pins?: ListedIntegrationPin[];
    /** The space's connections to Gmail (none by default), or a fetch in flight. */
    connections?: unknown[] | "loading";
    /** The rows of « Tous les espaces ». */
    organization?: {
      canWrite: boolean;
      /** The organization's pin read (`orgView()` by default): `null` for a 404, or a failure. */
      read?: Seeded;
      /** The organization's integration index (Gmail, authenticated, by default). */
      index?: Seeded;
    };
    /** The working space's own detail of Gmail. */
    detail?: Record<string, unknown>;
    /** Rendered instead of the block, on the same reads. */
    element?: ReactElement;
  } = {},
): string {
  const qc = new QueryClient();
  const key = (path: string, params: Record<string, unknown>) =>
    $api.queryOptions("get", path as "/api/integrations/{packageId}", {
      params: params as never,
    }).queryKey;
  qc.setQueryData(key("/api/spaces", { header: { "X-Org-Id": ORG } }), {
    object: "list",
    data: [
      {
        object: "space",
        id: SPACE,
        orgId: ORG,
        name: "Default",
        icon: null,
        color: null,
        isDefault: true,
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
      },
    ],
    hasMore: false,
  });
  const integration = { path: { packageId: GMAIL }, header: scoped };
  qc.setQueryData(
    ["get", "/api/integrations", "by-id", ORG, SPACE, [GMAIL]],
    [
      {
        id: GMAIL,
        manifest: { display_name: "Gmail", auths: { oauth: { type: "oauth2" } } },
        auths: [],
        active: opts.active ?? true,
        refuse_broader_connections: false,
        organization: { refuse_broader_connections: false },
        ...opts.detail,
      },
    ],
  );
  const list = (data: unknown[]) => ({ object: "list", data, hasMore: false });
  qc.setQueryData(key("/api/integrations/{packageId}/pins", integration), list(opts.pins ?? []));
  // A failure or a fetch in flight as it stands: this render does not ask again.
  qc.setDefaultOptions({ queries: { retryOnMount: false } });
  const seed = (queryKey: readonly unknown[], value: Seeded) => {
    if (value instanceof ApiError || value === "loading") {
      const query = qc.getQueryCache().build(qc, { queryKey });
      query.setState(
        value === "loading"
          ? { ...query.state, fetchStatus: "fetching" }
          : { ...query.state, status: "error", fetchStatus: "idle", error: value },
      );
    } else qc.setQueryData(queryKey, value);
  };
  seed(
    key("/api/org-integrations/{scope}/{name}/pins/{agentPackageId}", {
      path: { scope: "@acme", name: "gmail", agentPackageId: AGENT },
      header: { "X-Org-Id": ORG },
    }),
    opts.organization?.read === undefined ? orgView() : opts.organization.read,
  );
  seed(
    packageKeys.list("integrations", ORG, ACROSS_SPACES),
    opts.organization?.index ?? [{ id: GMAIL, name: "Gmail", authenticated: true }],
  );
  seed(
    key("/api/integrations/{packageId}/connections", integration),
    opts.connections === "loading" ? "loading" : list(opts.connections ?? []),
  );
  qc.setQueryData(
    key("/api/integrations/{packageId}/consuming-agents", integration),
    list([{ agent_package_id: AGENT, display_name: "Mailer" }]),
  );
  return renderInSpace(
    opts.element ?? (
      <AgentIntegrationsBlock
        entries={[{ id: GMAIL, version: "1.0.0", tools: undefined, scopes: undefined }]}
        agentPackageId={AGENT}
        {...(opts.schedule && { scheduleOverrides: { value: {}, onChange: () => {} } })}
        {...(opts.organization && {
          organization: { canWrite: opts.organization.canWrite, agentName: "Mailer" },
        })}
        empty={EMPTY}
      />
    ),
    { queryClient: qc, spanning: false, orgId: ORG, spaceId: SPACE, rest: "agents" },
  );
}

describe("AgentIntegrationsBlock — the admin pin in the row's « … »", () => {
  it("is offered to a caller holding integrations:configure, and to nobody else", () => {
    expect(renderAs(["integrations:read", "integrations:configure"])).toContain(
      `aria-label="${MENU}"`,
    );
    const member = renderAs(["integrations:read", "integrations:connect"]);
    expect(member).not.toContain(MENU);
  });

  it("is not offered on an integration that is not active in the space", () => {
    const admin = ["integrations:read", "integrations:configure"];
    // Control: the same caller and row, active, has it.
    expect(renderAs(admin, { active: true })).toContain(MENU);
    expect(renderAs(admin, { active: false })).not.toContain(MENU);
  });

  it("reads the space library only for an integration it may offer to activate", () => {
    const admin = ["integrations:read", "integrations:configure"];
    const libraryEnabled = (active: boolean) => {
      const api = $api as unknown as { useQuery: (...args: unknown[]) => unknown };
      const query = spyOn(api, "useQuery");
      try {
        renderAs(admin, { active });
        return query.mock.calls
          .filter((call) => call[1] === "/api/spaces/{id}/library")
          .map((call) => (call[3] as { enabled?: boolean }).enabled);
      } finally {
        query.mockRestore();
      }
    };
    expect(libraryEnabled(false)).toEqual([true]);
    // Active here, the row draws no « Activer »: nothing reads the library.
    expect(libraryEnabled(true)).toEqual([]);
  });

  it("is not offered on a schedule's rows: a pin binds the agent, not the schedule", () => {
    const html = renderAs(["integrations:read", "integrations:configure"], { schedule: true });
    expect(html).not.toContain(MENU);
  });

  const t = (key: string) => i18n.t(key);
  function actionsFor(
    pin: EditorPin | undefined,
    opts: { active?: boolean; loaded?: boolean; level?: "space" | "organization" } = {},
  ) {
    const added: (string | undefined)[] = [];
    const edited: EditorPin[] = [];
    const overridden: EditorPin[] = [];
    const removed: EditorPin[] = [];
    const loaded = opts.loaded ?? true;
    const actions = pinRowActions({
      t,
      testKey: GMAIL,
      agentPackageId: AGENT,
      pin,
      agentActive: opts.active ?? true,
      editor: {
        level: opts.level ?? "space",
        add: loaded ? (agent) => added.push(agent) : undefined,
        edit: loaded ? (p) => edited.push(p) : undefined,
        override: loaded ? (p) => overridden.push(p) : undefined,
        remove: (p) => removed.push(p),
      },
    });
    return { actions, added, edited, overridden, removed };
  }

  it("imposes connections when the agent has none, on the form fixed to this agent", () => {
    const { actions, added } = actionsFor(undefined);
    expect(actions.map((a) => [a.id, a.label, a.hidden === true])).toEqual([
      ["impose", "Définir des connexions spécifiques", false],
    ]);
    actions[0]!.onSelect!();
    expect(added).toEqual([AGENT]);
  });

  it("offers no « Imposer » for an agent not active in the space, nor before the connections load", () => {
    expect(actionsFor(undefined, { active: false }).actions[0]).toMatchObject({ hidden: true });
    expect(actionsFor(undefined, { loaded: false }).actions[0]).toMatchObject({
      disabled: true,
      onSelect: undefined,
    });
  });

  it("edits or removes a stored pin, removing only through its confirmation", () => {
    const stored = adminPin({ connection_ids: [candidate(true).id] });
    const { actions, edited, removed } = actionsFor(stored);
    expect(actions.map((a) => [a.id, a.label, a.destructive === true])).toEqual([
      ["edit-pin", "Modifier les connexions spécifiques", false],
      ["remove-pin", "Retirer les connexions spécifiques", true],
    ]);
    actions[0]!.onSelect!();
    expect(edited).toEqual([stored]);
    // « Retirer » names the pin to confirm: the editor opens `PinDeleteConfirm`, whose button deletes.
    actions[1]!.onSelect!();
    expect(removed).toEqual([stored]);
    expect(actionsFor(stored, { loaded: false }).actions[0]).toMatchObject({ disabled: true });
  });

  it("offers only « Définir » over a pin inherited from the organization, prefilled with it", () => {
    const inherited = adminPin({ connection_ids: [candidate(true).id], level: "organization" });
    const { actions, added, edited, overridden, removed } = actionsFor(inherited);
    expect(actions.map((a) => [a.id, a.label, a.hidden === true])).toEqual([
      ["impose", "Définir des connexions spécifiques", false],
    ]);
    actions[0]!.onSelect!();
    expect(overridden).toEqual([inherited]);
    expect([added, edited, removed]).toEqual([[], [], []]);
    expect(actionsFor(inherited, { active: false }).actions[0]).toMatchObject({ hidden: true });
    expect(actionsFor(inherited, { loaded: false }).actions[0]).toMatchObject({ disabled: true });
  });

  it("names the organization's own pin as a space's, edited or removed", () => {
    const own = adminPin({ level: "organization" });
    const { actions, edited, removed } = actionsFor(own, { level: "organization" });
    expect(actions.map((a) => [a.id, a.label])).toEqual([
      ["edit-pin", "Modifier les connexions spécifiques"],
      ["remove-pin", "Retirer les connexions spécifiques"],
    ]);
    actions[0]!.onSelect!();
    actions[1]!.onSelect!();
    expect([edited, removed]).toEqual([[own], [own]]);
  });

  /**
   * The organization's pin editor of the agent for Gmail, on its pin and default reads (`seed`),
   * after its first row action ran: the update in render re-renders in the same pass, a DOM-less
   * render's one way to see the form.
   */
  function orgEditorOpened(seed: { pin?: unknown; orgDefault?: unknown }) {
    const qc = new QueryClient();
    const path = { scope: "@acme", name: "gmail" };
    const header = { "X-Org-Id": ORG };
    if (seed.pin) {
      const read = "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}";
      const params = { path: { ...path, agentPackageId: AGENT }, header };
      qc.setQueryData($api.queryOptions("get", read, { params }).queryKey, seed.pin);
    }
    if (seed.orgDefault) {
      const read = "/api/org-integrations/{scope}/{name}/default";
      qc.setQueryData(
        $api.queryOptions("get", read, { params: { path, header } }).queryKey,
        seed.orgDefault,
      );
    }
    let opened: {
      read: unknown;
      actions: ReturnType<typeof pinRowActions>;
      form?: Record<string, unknown>;
    };
    let acted = false;
    function Probe(): null {
      const editor = useOrgPinEditor(GMAIL, { agent_package_id: AGENT, display_name: "Mailer" });
      const actions = pinRowActions({
        t,
        testKey: GMAIL,
        agentPackageId: AGENT,
        pin: editor.pin,
        editor,
      });
      opened = {
        read: editor.read,
        actions,
        form: findElement(editor.dialogs, (el) => el.type === PinFormModal)?.props,
      };
      if (!acted) {
        acted = true;
        actions[0]?.onSelect?.();
      }
      return null;
    }
    // The organization's level: « Tous les espaces », no space.
    renderInSpace(<Probe />, { queryClient: qc, spanning: true, orgId: ORG, spaceId: null });
    return opened!;
  }

  const NO_DEFAULT = { connection_ids: null, enforce: false, overrides: [], connections: [] };

  it("defines the organization's pin of an agent it sets none for, on the form fixed to it", () => {
    const { read, actions, form } = orgEditorOpened({ pin: orgView(), orgDefault: NO_DEFAULT });
    expect(read).toBeDefined();
    expect(actions.map((a) => [a.id, a.hidden === true])).toEqual([["impose", false]]);
    expect(form).toMatchObject({ level: "organization", pin: null, agentId: AGENT });
  });

  it("opens no form while the organization's default, which may refuse « plus », is unread", () => {
    const { actions, form } = orgEditorOpened({ pin: orgView() });
    expect(actions[0]).toMatchObject({ disabled: true, onSelect: undefined });
    expect(form).toBeUndefined();
  });

  it("locks « plus » in the organization's form while the organization's default is enforced", () => {
    const enforcedDefault = (orgDefault: { connection_ids: string[] | null; enforce: boolean }) =>
      orgEditorOpened({
        pin: orgView(),
        orgDefault: { ...orgDefault, overrides: [], connections: [ORG_CONNECTION] },
      }).form?.enforcedDefault;
    const ids = [ORG_CONNECTION.id];
    expect(enforcedDefault({ connection_ids: ids, enforce: true })).toBe(true);
    expect(enforcedDefault({ connection_ids: ids, enforce: false })).toBe(false);
    expect(enforcedDefault({ connection_ids: null, enforce: true })).toBe(false);
  });

  it("names the organization's enforced default, not the space's, as what refuses « plus »", () => {
    const refusal = (level: "space" | "organization") => {
      function Probe() {
        const tree = PinFormModal({
          packageId: GMAIL,
          level,
          pin: null,
          prefill: {
            agent_package_id: AGENT,
            connection_ids: [ORG_CONNECTION.id],
            allow_additional_connections: true,
            level: "organization",
          },
          agents: [{ agent_package_id: AGENT, display_name: "Mailer" }],
          agentId: AGENT,
          connections: [ORG_CONNECTION],
          enforcedDefault: true,
          onClose: () => {},
        });
        return findElement(tree, (el) => el.type === PinFormFields) ?? null;
      }
      return render(<Probe />);
    };
    const at = (key: string) => i18n.t(key, { ns: "settings" });
    expect(refusal("organization")).toContain(
      at("integration.admin.orgPin.additionsEnforcedDefault"),
    );
    expect(refusal("organization")).not.toContain(
      at("integration.admin.pinManagement.additionsEnforcedDefault"),
    );
    expect(refusal("space")).toContain(
      at("integration.admin.pinManagement.additionsEnforcedDefault"),
    );
  });

  it("opens the integration page's form with this agent chosen and fixed", () => {
    let tree: ReactNode = null;
    function Probe(): null {
      tree = PinFormModal({
        packageId: GMAIL,
        level: "space",
        pin: null,
        agents: [{ agent_package_id: AGENT, display_name: "Mailer" }],
        agentId: AGENT,
        connections: [],
        enforcedDefault: false,
        onClose: () => {},
      });
      return null;
    }
    render(<Probe />);
    const fields = findElement(tree, (el) => el.type === PinFormFields);
    expect(fields?.props).toMatchObject({ agentFixed: true, draft: { agent: AGENT } });
  });
});

describe("bindsConnection — which integrations have a row", () => {
  const authed = { manifest: { auths: { oauth: { type: "oauth2" } } } } as never;
  const open = { manifest: {} } as never;

  it("judges on the readiness entry when it answered", () => {
    expect(bindsConnection(authed, { connection_required: false })).toBe(false);
    expect(bindsConnection(open, { connection_required: true })).toBe(true);
  });

  it("falls back to the live manifest while the readiness is not available", () => {
    expect(bindsConnection(open, undefined)).toBe(false);
    expect(bindsConnection(authed, undefined)).toBe(true);
    expect(bindsConnection(undefined, undefined)).toBe(true);
  });
});

/** The rows of « Tous les espaces » on the organization's pin `read`, for a writer unless `canWrite` is false. */
const atOrganization = (read?: Seeded, canWrite = true) =>
  renderAs(ADMIN, { organization: { canWrite, read } });

describe("AgentIntegrationsBlock — the organization's connections in « Tous les espaces »", () => {
  const settings = (key: string) => i18n.t(`settings:${key}`);
  const t = (key: string) => i18n.t(`agents:${key}`);
  const own = { connection_ids: [], allow_additional_connections: false };
  const overrides = [
    { id: "spc_b", name: "Studio", value: own, can_reset: true },
    { id: "spc_c", name: "Coffre", value: own, can_reset: true },
  ];
  const imposed = orgView({ connection_ids: [ORG_CONNECTION.id] });

  it("reads the connections the organization imposes and whether members add theirs, no picker", () => {
    const html = atOrganization(
      orgView({ connection_ids: [ORG_CONNECTION.id], allow_additional_connections: true }),
    );
    expect(html).toContain('data-testid="organization-pin"');
    expect(html).toContain("Équipe — Bob");
    expect(html).toContain(settings("integration.admin.pinManagement.modePlus"));
    expect(html).toContain(t("detail.connectionsTable.organizationConnections"));
    expect(html).not.toContain(t("detail.connectionsTable.account"));
    expect(html).toContain(`aria-label="${MENU}"`);
    expect(atOrganization(imposed)).toContain(
      settings("integration.admin.pinManagement.modeExact"),
    );
  });

  it("says none is set when the organization pins nothing", () => {
    const html = atOrganization();
    expect(html).toContain('data-testid="organization-pin-none"');
    expect(html).not.toContain("Équipe — Bob");
  });

  it("reads as text without org-integrations:configure: no menu", () => {
    const html = atOrganization(imposed, false);
    expect(html).toContain("Équipe — Bob");
    expect(html).not.toContain(MENU);
  });

  it("counts the spaces setting their own connections in the overrides pill, whether the organization sets one or none", () => {
    expect(atOrganization({ ...imposed, overrides })).toContain("Réécrit dans 2 espaces");
    const none = atOrganization(orgView({ overrides }));
    expect(none).toContain('data-testid="organization-pin-none"');
    expect(none).toContain('data-testid="overrides-pill"');
    expect(none).toContain("Réécrit dans 2 espaces");
    expect(atOrganization(imposed)).not.toContain("overrides-pill");
  });

  it("announces a space's reset by the pin's own rule, from the organization's pin and the space's", () => {
    const qc = new QueryClient();
    const read = "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}";
    const params = {
      path: { scope: "@acme", name: "gmail", agentPackageId: AGENT },
      header: { "X-Org-Id": ORG },
    };
    qc.setQueryData(
      $api.queryOptions("get", read, { params }).queryKey,
      orgView({ connection_ids: [ORG_CONNECTION.id], overrides }),
    );
    let consequence: unknown;
    function Probe(): null {
      const tree = OrganizationPinSummary({ integrationId: GMAIL, agentPackageId: AGENT });
      consequence = findElement<{ consequence: unknown }>(
        tree,
        (el) => el.type === IntegrationOverridesPill,
      )?.props.consequence;
      return null;
    }
    // The organization's level: « Tous les espaces », no space.
    renderInSpace(<Probe />, { queryClient: qc, spanning: true, orgId: ORG, spaceId: null });
    expect(consequence).toBe(pinResetConsequence);
  });
});

/** The pin summary's mode line, as its skeleton draws it. */
const SUMMARY_SKELETON = "h-3 w-32";

describe("AgentIntegrationsBlock — the organization's pin being read", () => {
  it("keeps the menu's place and the summary's two lines", () => {
    const html = atOrganization("loading");
    expect(html).toContain("size-7 rounded-md");
    expect(html).toContain(SUMMARY_SKELETON);
  });

  it("CONTROL: an unreadable pin leaves neither", () => {
    const html = atOrganization(null);
    expect(html).not.toContain("size-7 rounded-md");
    expect(html).not.toContain(SUMMARY_SKELETON);
  });
});

describe("AgentIntegrationsBlock — an organization's pin the reader cannot read", () => {
  it("says so in one muted sentence for a 404 (read as none), with no menu", () => {
    const html = atOrganization(null);
    expect(html).toContain('data-testid="organization-pin-unreadable"');
    expect(html).not.toContain(MENU);
  });

  it("CONTROL: any other failure is named as an error", () => {
    const failure = new ApiError("internal_error", "boom", 500);
    const html = atOrganization(failure);
    expect(html).not.toContain('data-testid="organization-pin-unreadable"');
    expect(html).toContain(errorMessage(failure));
  });
});

describe("AgentIntegrationsBlock — the rows of « Tous les espaces » ignore the working space", () => {
  const organization = (index: Seeded) => ({ canWrite: true, index });

  it("names an integration from the organization's index, not the working space's detail", () => {
    const html = renderAs(ADMIN, {
      organization: organization([{ id: GMAIL, name: "Gmail Org", authenticated: true }]),
      detail: { manifest: { display_name: "Gmail Espace", auths: { oauth: { type: "oauth2" } } } },
    });
    expect(html).toContain("Gmail Org");
    expect(html).not.toContain("Gmail Espace");
    // The access methods are the working space's read: not shown across spaces.
    expect(html).not.toContain(i18n.t("settings:integration.auth.type.oauth2"));
  });

  it("has no row for an integration declaring no auths, whatever the working space reads", () => {
    const html = renderAs(ADMIN, {
      organization: organization([{ id: GMAIL, name: "Gmail", authenticated: false }]),
    });
    expect(html).not.toContain(`integration-row-${GMAIL}`);
    expect(html).toContain('data-testid="no-connectable-integration"');
  });

  it("keeps a row, under its id, for an integration the index does not list", () => {
    const html = renderAs(ADMIN, {
      organization: organization([]),
      detail: { manifest: { display_name: "Gmail Espace" } },
    });
    expect(html).toContain(`integration-row-${GMAIL}`);
    expect(html).toContain(`aria-label="Actions pour ${GMAIL}"`);
    expect(html).not.toContain("Gmail Espace");
  });

  it("draws one card skeleton per integration while the index loads, no raw id shown", () => {
    const html = renderAs(ADMIN, { organization: organization("loading") });
    expect(html).toContain("animate-pulse");
    expect(html).toContain(`data-testid="integration-row-${GMAIL}"`);
    expect(html).toContain("rounded-lg border");
    expect(html).toContain(i18n.t("agents:detail.connectionsTable.organizationConnections"));
    expect(html).not.toContain(`title="${GMAIL}"`);
    expect(html).not.toContain("h-10 w-full max-w-md");
    // The pin summary's own wait, so its read landing moves nothing.
    expect(html).toContain(SUMMARY_SKELETON);
  });

  it("names a failed index read, no row under a raw id", () => {
    const failure = new ApiError("internal_error", "boom", 500);
    const html = renderAs(ADMIN, { organization: organization(failure) });
    expect(html).toContain(errorMessage(failure));
    expect(html).not.toContain(`integration-row-${GMAIL}`);
  });

  it("CONTROL: inside a space, the working space's detail decides both", () => {
    const named = renderAs(ADMIN, {
      detail: { manifest: { display_name: "Gmail Espace", auths: { oauth: { type: "oauth2" } } } },
    });
    expect(named).toContain("Gmail Espace");
    const open = renderAs(ADMIN, { detail: { manifest: { display_name: "Gmail" } } });
    expect(open).not.toContain(`integration-row-${GMAIL}`);
  });
});

describe("the admin pin inherited from the organization, inside a space", () => {
  it("is marked « Hérité de l’organisation » beside the row's menu", () => {
    const html = renderAs(ADMIN, { pins: [adminPin({ level: "organization" })] });
    expect(html).toContain(`data-testid="pin-inherited-${GMAIL}"`);
    expect(renderAs(ADMIN, { pins: [adminPin()] })).not.toContain(`pin-inherited-${GMAIL}`);
  });
});

describe("a team space's own admin pin, beside the organization's", () => {
  // The list carries the organization's pin a team space's own replaces; it names a shared one.
  const organization = { connection_ids: [ORG_CONNECTION.id], allow_additional_connections: false };
  const shared = [{ ...ORG_CONNECTION, shared_here: true }];
  const NOTE = 'data-testid="organization-value-note"';

  it("says the organization's pin under the row, with « Rétablir »", () => {
    const html = renderAs(ADMIN, { pins: [adminPin({ organization })], connections: shared });
    expect(html).toContain(NOTE);
    expect(html).toContain("Organisation : Équipe — Bob");
    expect(html).toContain('data-testid="organization-value-reset"');
  });

  it("CONTROL: says nothing when the list carries no organization's pin, nor names one too early", () => {
    expect(renderAs(ADMIN, { pins: [adminPin()], connections: shared })).not.toContain(NOTE);
    // While the connections load, a named one is not yet « unavailable ».
    const loading = renderAs(ADMIN, { pins: [adminPin({ organization })], connections: "loading" });
    expect(loading).not.toContain(NOTE);
    expect(loading).not.toContain(i18n.t("settings:integration.admin.unavailableConnection"));
  });

  /** The space's pin editor on these reads: the row's menu, and what the note's « Rétablir » does. */
  function ownPin(own: ListedIntegrationPin) {
    let actions: ReturnType<typeof pinRowActions> = [];
    let note: { consequence: string | null; onReset: (done: () => void) => void } | undefined;
    function Probe(): null {
      const editor = useSpacePinEditor(GMAIL);
      actions = pinRowActions({
        t: (key) => i18n.t(key),
        testKey: GMAIL,
        agentPackageId: AGENT,
        pin: own,
        editor,
      });
      note = findElement<NonNullable<typeof note>>(
        OrganizationPinNote({ editor, pin: own }),
        (el) => "onReset" in el.props,
      )?.props;
      return null;
    }
    renderAs(ADMIN, { pins: [own], connections: shared, element: <Probe /> });
    return { removal: actions.find((a) => a.id === "remove-pin"), note };
  }

  it("leaves « Retirer » to the note's « Rétablir » while the organization's pin takes over", () => {
    expect(ownPin(adminPin({ organization })).removal).toMatchObject({ hidden: true });
    expect(ownPin(adminPin()).removal).toMatchObject({ hidden: false });
  });

  it("asks first only when restoring the organization's pin does more, as its pill does", () => {
    expect(ownPin(adminPin({ organization })).note?.consequence).toBeNull();
    const open = adminPin({ organization, allow_additional_connections: true });
    expect(ownPin(open).note?.consequence).toBe(
      i18n.t("settings:integration.admin.orgPin.resetClearsChoicesAndSchedules"),
    );
  });

  it("deletes the space's own pin on its door when « Rétablir » goes ahead", async () => {
    const del = spyOn(client, "DELETE").mockResolvedValue({
      data: { schedules_disabled_count: 0 },
    });
    try {
      let done = false;
      ownPin(adminPin({ organization })).note!.onReset(() => (done = true));
      for (let turn = 0; turn < 100 && !done; turn++) await Bun.sleep(1);
      expect(del.mock.calls).toEqual([
        [
          "/api/integrations/{packageId}/pins/{agentPackageId}",
          {
            params: {
              path: { packageId: GMAIL, agentPackageId: AGENT },
              header: { "X-Org-Id": undefined, "X-Space-Id": "spc_a" },
            },
          },
        ],
      ] as never);
      expect(done).toBe(true);
    } finally {
      del.mockRestore();
    }
  });
});

describe("an admin pin's writes", () => {
  it("PUT the whole pin, and DELETE it, on the door of its level, for the agent", async () => {
    const body = { connection_ids: [ORG_CONNECTION.id], allow_additional_connections: true };
    const doors = [
      [
        "organization",
        "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}",
        { scope: "@acme", name: "gmail", agentPackageId: AGENT },
      ],
      [
        "space",
        "/api/integrations/{packageId}/pins/{agentPackageId}",
        { packageId: GMAIL, agentPackageId: AGENT },
      ],
    ] as const;
    for (const [level, door, path] of doors) {
      const put = spyOn(client, "PUT").mockResolvedValue({ data: {} });
      const del = spyOn(client, "DELETE").mockResolvedValue({
        data: { schedules_disabled_count: 0 },
      });
      try {
        let writes!: [ReturnType<typeof useUpsertAdminPin>, ReturnType<typeof useDeleteAdminPin>];
        function Probe(): null {
          writes = [useUpsertAdminPin(GMAIL, level), useDeleteAdminPin(GMAIL, level)];
          return null;
        }
        render(<Probe />, { queryClient: new QueryClient() });
        await writes[0].mutateAsync({ agentPackageId: AGENT, body });
        await writes[1].mutateAsync(AGENT);
        // The space's door names the page's space (none in this address); the org's names none.
        const params =
          level === "space"
            ? { path, header: { "X-Org-Id": undefined, "X-Space-Id": undefined } }
            : { path };
        expect(put.mock.calls).toEqual([[door, { params, body }]] as never);
        expect(del.mock.calls).toEqual([[door, { params }]] as never);
      } finally {
        put.mockRestore();
        del.mockRestore();
      }
    }
  });
});

describe("AgentIntegrationsBlock — API access", () => {
  const badge = (apiAccess: ApiAccess | undefined) => {
    const html = renderCard(unbound(), { apiAccess });
    return new RegExp(`data-testid="integration-api-access-${GMAIL}"[^>]*>([^<]*)<`).exec(
      html,
    )?.[1];
  };

  it("names the limit, and says nothing without one", () => {
    expect(badge(undefined)).toBeUndefined();
    expect(badge({ methods: ["GET"] })).toBe(label("apiAccessReadOnly"));
    expect(badge({ methods: ["GET", "POST"] })).toBe(label("apiAccessLimited"));
    expect(badge({ methods: ["GET"], uris: ["https://a.test/**"] })).toBe(
      label("apiAccessLimited"),
    );
    expect(badge({ methods: [], uris: [] })).toBe(label("apiAccessUnreadable"));
  });

  it("lists the methods and URLs behind the badge", () => {
    const html = render(<ApiAccessDetails access={{ uris: ["https://a.test/**"] }} />);
    expect(html).toContain(label("apiAccessMethods", { methods: label("apiAccessAllMethods") }));
    expect(html).toContain("https://a.test/**");
  });
});

describe("AgentIntegrationsBlock — a connection broader than the agent asks", () => {
  it("says it once the connection is bound, without blocking the card", () => {
    const html = renderCard(
      unbound({
        source: "fallback_auto",
        warning: null,
        resolved_connection_ids: [candidate(true).id],
        candidates: [{ ...candidate(true), scope_fit: "broader", extra_scopes: ["send"] }],
      }),
      { pickerDetail: true },
    );
    expect(html).toContain(`member-pick-broader-${GMAIL}`);
    expect(html).toContain(label("integrationMemberPicker.broaderThanAgent"));
    expect(html).toContain(label("connectionsTable.ready"));
  });
});
