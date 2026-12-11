// SPDX-License-Identifier: Apache-2.0

/**
 * The default connections of an integration at both levels. In a space: a stored default whose
 * members are all unshared has nothing the server accepts to write a mode change with, so the
 * section says so instead of a draft that reads as saved; an enforced default accepts no addition,
 * so « imposée » is refused, naming the agents, while an admin pin of an active agent (the pin's
 * own `agent_active`) is in « Ces connexions, plus celles de l’utilisateur » (the server answers
 * 409). The organization's default reaches a team space without its own (« Hérité de
 * l’organisation »), editing it writes the space's own, and a space's own says the organization's
 * beside it with « Rétablir »; never in a personal space. In « Tous les espaces » the section
 * reads and writes the organization's, its overrides in the pill, reset through its door.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { OrgIntegrationDefaultView } from "@appstrate/shared-types";
import { installFakeStorage } from "../../../test/fake-storage.ts";
import type { IntegrationConnection } from "../../../hooks/use-integrations.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { IntegrationDefaultSection } = await import("../integration-default-section.tsx");
const { AccessRulesSection } = await import("../access-rules-section.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { $api, client } = await import("../../../api/client.ts");
const i18nModule = await import("../../../i18n.ts");
const settingsFr = (await import("../../../locales/fr/settings.json")).default;
const settingsEn = (await import("../../../locales/en/settings.json")).default;
const commonFr = (await import("../../../locales/fr/common.json")).default;

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const ORG_ID = "org_1";
const SPACE_ID = "spc_a";
const INTEGRATION = "@acme/gmail";
const HEADER = { "X-Org-Id": ORG_ID, "X-Space-Id": SPACE_ID };
const SHARED = "11111111-1111-4111-8111-111111111111";
const ORG_CONNECTION = "22222222-2222-4222-8222-222222222222";
const GONE = "33333333-3333-4333-8333-333333333333";
const SPACE_DOOR = "/api/integrations/{packageId}/default";
const ORG_DOOR = "/api/org-integrations/{scope}/{name}/default";

function connection(id: string, label = "web"): IntegrationConnection {
  return {
    id,
    auth_key: "primary",
    account_id: "root@web",
    label,
    owner_user_id: "usr_me",
    owner_end_user_id: null,
    owner_name: "Moi",
    scopes_granted: [],
    scope: "org",
    spaceId: null,
    shared_here: true,
    shared_space_ids: [SPACE_ID],
    origin_space_id: null,
    needs_reconnection: false,
  } as unknown as IntegrationConnection;
}

function orgView(over: Partial<OrgIntegrationDefaultView> = {}): OrgIntegrationDefaultView {
  return {
    connection_ids: [ORG_CONNECTION],
    enforce: false,
    overrides: [],
    connections: [{ id: ORG_CONNECTION, label: "équipe", owner_name: "Moi" }],
    ...over,
  };
}

interface Fixture {
  pins?: {
    agent_package_id: string;
    allow_additional_connections: boolean;
    agent_active?: boolean;
  }[];
  agentsLoaded?: boolean;
  enforce?: boolean;
  retiredAuth?: boolean;
  /** Where the space's default in force is stored; `null`: none in force (204). */
  level?: "space" | "organization" | null;
  /** The organization's read (none set by default), `null` for a 404, an `Error` when it failed. */
  organization?: OrgIntegrationDefaultView | null | Error;
  personal?: boolean;
  /** « Tous les espaces ». */
  overview?: boolean;
  permissions?: string[];
}

function seeded(storedIds: string[], fixture: Fixture) {
  const {
    pins = [],
    agentsLoaded = true,
    enforce = false,
    level = "space",
    organization = orgView({ connection_ids: null }),
    personal = false,
    permissions = ["integrations:read", "integrations:configure", "org-integrations:configure"],
  } = fixture;
  // Two spaces: « Tous les espaces » is offered only across several.
  const qc = memberSpaceClient([
    { ...testSpace(SPACE_ID, permissions), personal },
    testSpace("spc_b", permissions),
  ]);
  // A failed read stays failed while rendering, as after its retries.
  qc.setDefaultOptions({ queries: { retryOnMount: false } });
  // The typed client's key, `[method, path, init]`, for the working space's reads.
  const scoped = (path: string) => [
    "get",
    path,
    { params: { path: { packageId: INTEGRATION }, header: HEADER } },
  ];
  qc.setQueryData(
    scoped(SPACE_DOOR),
    level === null
      ? null
      : { integration_package_id: INTEGRATION, connection_ids: storedIds, enforce, level },
  );
  qc.setQueryData(scoped("/api/integrations/{packageId}/connections"), {
    object: "list",
    hasMore: false,
    data: [connection(SHARED), connection(ORG_CONNECTION, "équipe")],
  });
  // Fixtures, not wire-complete rows: the section reads only these fields.
  qc.setQueryData(scoped("/api/integrations/{packageId}/pins"), {
    object: "list",
    hasMore: false,
    data: pins.map((p) => ({
      agent_active: true,
      ...p,
      integration_package_id: INTEGRATION,
      connection_ids: [SHARED],
    })),
  });
  if (agentsLoaded)
    qc.setQueryData(scoped("/api/integrations/{packageId}/consuming-agents"), {
      object: "list",
      hasMore: false,
      data: [
        { agent_package_id: "@acme/ops", display_name: "Ops" },
        { agent_package_id: "@acme/triage", display_name: "Triage" },
      ],
    });
  if (organization instanceof Error) {
    const query = qc.getQueryCache().build(qc, { queryKey: ORG_KEY });
    query.setState({ ...query.state, status: "error", error: organization });
  } else qc.setQueryData(ORG_KEY, organization);
  return qc;
}

/** The organization's read, as `useOrgIntegrationDefault` keys it. */
const ORG_KEY = $api.queryOptions("get", ORG_DOOR, {
  params: { path: { scope: "@acme", name: "gmail" }, header: { "X-Org-Id": ORG_ID } },
}).queryKey;

/** The working space's default in force, as `useSpaceIntegrationDefault` keys it. */
const SPACE_KEY = [
  "get",
  SPACE_DOOR,
  { params: { path: { packageId: INTEGRATION }, header: HEADER } },
];

const inSpace = (fixture: Fixture) => ({
  overview: fixture.overview ?? false,
  orgId: ORG_ID,
  spaceId: SPACE_ID,
});

function section(
  storedIds: string[],
  pins: Fixture["pins"] = [],
  fixture: Omit<Fixture, "pins"> = {},
  qc: QueryClient = seeded(storedIds, { ...fixture, pins }),
): string {
  return renderInSpace(
    fixture.retiredAuth ? (
      <AccessRulesSection
        packageId={INTEGRATION}
        blocked={false}
        blockedByOrganization={false}
        existingOnly
      />
    ) : (
      <IntegrationDefaultSection packageId={INTEGRATION} />
    ),
    { queryClient: qc, ...inSpace(fixture) },
  );
}

/** The props the section hands its one editor (`DefaultForm`), read without rendering it. */
interface FormProps {
  stored: { connection_ids: string[]; enforce: boolean } | null;
  offersChoice: boolean;
  error: unknown;
  note: ReactNode;
  save: (value: { connection_ids: string[]; enforce: boolean } | null) => Promise<void>;
}

/** The section's editor element, its section's hooks run by the caller (a component render). */
function formElement(): ReactElement<FormProps> | undefined {
  const walk = (node: ReactNode): ReactElement<FormProps> | undefined => {
    if (!isValidElement<Record<string, unknown>>(node)) return undefined;
    if ("offersChoice" in node.props) return node as unknown as ReactElement<FormProps>;
    if (typeof node.type === "function") {
      return walk((node.type as (p: unknown) => ReactNode)(node.props));
    }
    return undefined;
  };
  return walk(<IntegrationDefaultSection packageId={INTEGRATION} />);
}

function form(
  storedIds: string[],
  fixture: Fixture,
  qc: QueryClient = seeded(storedIds, fixture),
): FormProps | undefined {
  let props: FormProps | undefined;
  function Probe() {
    props = formElement()?.props;
    return null;
  }
  renderInSpace(<Probe />, { queryClient: qc, ...inSpace(fixture) });
  return props;
}

/** The first element of a tree (plain elements only) whose props satisfy `match`. */
function propsWhere(
  node: unknown,
  match: (props: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = propsWhere(child, match);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return undefined;
  if (match(node.props)) return node.props;
  return propsWhere(node.props.children, match);
}

/**
 * The editor as rendered after `act` edits it once: the editor's hooks run in the probe, so an
 * edit made while it renders re-renders it in the same pass (a DOM-less render's one way to edit).
 */
function edited(storedIds: string[], fixture: Fixture, act: (tree: ReactNode) => void): string {
  let acted = false;
  function Probe() {
    const element = formElement()!;
    const tree = (element.type as (p: FormProps) => ReactNode)(element.props);
    if (!acted) {
      acted = true;
      act(tree);
    }
    return <>{tree}</>;
  }
  return renderInSpace(<Probe />, { queryClient: seeded(storedIds, fixture), ...inSpace(fixture) });
}

/** Picks `mode` in the usage select. */
const pickMode = (mode: string) => (tree: ReactNode) =>
  (
    propsWhere(tree, (p) => p["aria-labelledby"] === "org-default-usage-label")!.onValueChange as (
      value: string,
    ) => void
  )(mode);

/** Ticks exactly `ids` in the default's connections. */
const tick = (ids: string[]) => (tree: ReactNode) =>
  (propsWhere(tree, (p) => p.idPrefix === "org-default-pick")!.onChange as (ids: string[]) => void)(
    ids,
  );

/** Resolves once `done` holds, failing after a bounded number of turns. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !done(); turn++) await Bun.sleep(1);
  expect(done()).toBe(true);
}

/**
 * The requests `act` sends through `method` (answered `answer`), and the reads sent meanwhile,
 * every read answered empty. Settled: the writes' answers are handled.
 */
async function sentWithReads(
  method: "PUT" | "DELETE" | "POST",
  act: () => unknown,
  answer: unknown = { schedules_disabled_count: 0 },
): Promise<{ writes: unknown[][]; reads: unknown[][] }> {
  const write = spyOn(client, method).mockResolvedValue({ data: answer });
  const read = spyOn(client, "GET").mockResolvedValue({ data: undefined });
  try {
    let settled = false;
    void Promise.resolve(act())
      .catch(() => {})
      .finally(() => (settled = true));
    await waitFor(() => write.mock.calls.length > 0 && settled);
    await Bun.sleep(5);
    return { writes: write.mock.calls, reads: [...read.mock.calls] };
  } finally {
    write.mockRestore();
    read.mockRestore();
  }
}

/** The requests `act` sends through `method`, every read answered empty. */
async function sent(method: "PUT" | "DELETE" | "POST", act: () => unknown): Promise<unknown[][]> {
  return (await sentWithReads(method, act)).writes;
}

describe("the space default's usage mode", () => {
  it("keeps an existing default and agent exception editable after the last auth is retired", () => {
    const html = section(
      [SHARED],
      [{ agent_package_id: "@acme/ops", allow_additional_connections: false }],
      { enforce: true, retiredAuth: true },
    );
    expect(html).toContain('data-testid="integration-default-section"');
    expect(html).toContain('data-testid="pin-management-section"');
    expect(html).toContain("Ops");
    expect(html).not.toContain('data-testid="pin-add"');
  });

  it("asks for shared connections before a mode change when every stored one is unshared", () => {
    const html = section([GONE]);
    expect(html).toContain('data-testid="org-default-mode-locked"');
    expect(html).toContain(settingsFr["integration.admin.orgDefault.pickBeforeMode"]);
  });

  it("lets the mode change while a stored connection is still shared", () => {
    expect(section([SHARED, GONE])).not.toContain('data-testid="org-default-mode-locked"');
  });
});

describe("the enforced mode beside admin pins in « plus » mode", () => {
  const locked = 'data-testid="org-default-forced-locked"';

  it("is refused, naming every agent whose pin is « plus »", () => {
    const html = section(
      [SHARED],
      [
        { agent_package_id: "@acme/ops", allow_additional_connections: true },
        { agent_package_id: "@acme/triage", allow_additional_connections: true },
        { agent_package_id: "@acme/closed", allow_additional_connections: false },
      ],
    );
    expect(html).toContain(locked);
    expect(html).toContain(
      "les connexions spécifiques de Ops, Triage sont en « Ces connexions, plus celles de l’utilisateur »",
    );
    expect(html).toContain("Passez-les d’abord en « Exactement ces connexions »");
    expect(html).not.toContain("@acme/closed");
  });

  it("ignores the « plus » pin of an agent inactive in the space, as the server does", () => {
    const html = section(
      [SHARED],
      [{ agent_package_id: "@acme/gone", allow_additional_connections: true, agent_active: false }],
    );
    expect(html).not.toContain(locked);
    expect(html).not.toContain("@acme/gone");
  });

  it("counts only the active agents when « plus » pins mix both", () => {
    const html = section(
      [SHARED],
      [
        { agent_package_id: "@acme/ops", allow_additional_connections: true },
        { agent_package_id: "@acme/gone", allow_additional_connections: true, agent_active: false },
      ],
    );
    expect(html).toContain(
      "les connexions spécifiques de Ops sont en « Ces connexions, plus celles de l’utilisateur »",
    );
    expect(html).not.toContain("@acme/gone");
  });

  it("needs no consuming-agents list to know the lock, naming the package until it loads", () => {
    const html = section(
      [SHARED],
      [{ agent_package_id: "@acme/ops", allow_additional_connections: true }],
      { agentsLoaded: false },
    );
    expect(html).toContain(locked);
    expect(html).toContain(
      "les connexions spécifiques de @acme/ops sont en « Ces connexions, plus celles de l’utilisateur »",
    );
  });

  it("is offered while every pin is « exact »", () => {
    const html = section(
      [SHARED],
      [{ agent_package_id: "@acme/ops", allow_additional_connections: false }],
    );
    expect(html).not.toContain(locked);
  });
});

describe("the space default's effect on members' own choices", () => {
  const note = 'data-testid="org-default-clears-choices"';

  it("is said beside an enforced default", () => {
    const html = section([SHARED], [], { enforce: true });
    expect(html).toContain(note);
    expect(html).toContain(settingsFr["integration.admin.orgDefault.clearsMemberChoices"]);
  });

  it("says every member's choices go, and schedules only when the default stops being enforced", () => {
    const key = "integration.admin.orgDefault.clearsMemberChoices";
    expect(settingsFr[key]).toMatch(/tous les membres/);
    expect(settingsFr[key]).not.toMatch(/sans épinglage/);
    expect(settingsFr[key]).toMatch(/ne sont désactivées que si .* pas quand son ensemble change/);
    expect(settingsEn[key]).toMatch(/every member/);
    expect(settingsEn[key]).not.toMatch(/without an admin pin/);
    expect(settingsEn[key]).toMatch(/only when .* not when its set changes/);
  });

  it("is not said while the mode is a soft default or a free choice", () => {
    expect(section([SHARED])).not.toContain(note);
    expect(section([])).not.toContain(note);
  });
});

describe("the space default's connections", () => {
  const box = (id: string) => `data-testid="org-default-pick-${id}"`;

  it("are the shared connections as boxes, the stored ones ticked", () => {
    const html = section([SHARED]);
    expect(html).toMatch(new RegExp(`aria-checked="true"[^>]*${box(SHARED)}`));
    expect(html).not.toContain('role="menu"');
  });

  it("list a stored member no longer shared unticked, and never tickable again", () => {
    const html = section([SHARED, GONE]);
    expect(html).toMatch(new RegExp(`disabled=""[^>]*aria-checked="false"[^>]*${box(GONE)}`));
    expect(html).toContain(settingsFr["integration.admin.unavailableConnection"]);
  });
});

describe("the organization's default, inside a team space", () => {
  const INHERITED = 'data-testid="org-default-inherited"';
  const NOTE = 'data-testid="organization-value-note"';

  it("reads « Hérité de l’organisation » with its value, and offers no « choice » to leave it", () => {
    const html = section([ORG_CONNECTION], [], { level: "organization" });
    expect(html).toContain(INHERITED);
    expect(html).toMatch(
      new RegExp(`aria-checked="true"[^>]*data-testid="org-default-pick-${ORG_CONNECTION}"`),
    );
    expect(form([ORG_CONNECTION], { level: "organization" })?.offersChoice).toBe(false);
  });

  it("is replaced by the space's own once edited: the save writes on the space's door", async () => {
    const save = form([ORG_CONNECTION], { level: "organization" })!.save;
    const body = { connection_ids: [SHARED], enforce: false };
    expect(await sent("PUT", () => save(body))).toEqual([
      [SPACE_DOOR, { params: { path: { packageId: INTEGRATION } }, body }],
    ]);
  });

  it("says the organization's value beside the space's own, whose « Rétablir » deletes the space's", async () => {
    const organization = orgView({ enforce: true });
    const html = section([SHARED], [], { organization });
    expect(html).toContain(NOTE);
    expect(html).toContain("Organisation : équipe — Moi · Connexions imposées");
    expect(html).toContain('data-testid="organization-value-reset"');
    expect(html).not.toContain(INHERITED);
    expect(form([SHARED], { organization })!.offersChoice).toBe(false);
    let onReset: (() => void) | undefined;
    edited([SHARED], { organization }, (tree) => {
      const note = propsWhere(tree, (p) => typeof p.text === "string" && "onReset" in p);
      onReset = note!.onReset as () => void;
    });
    expect(await sent("DELETE", onReset!)).toEqual([
      [SPACE_DOOR, { params: { path: { packageId: INTEGRATION } } }],
    ]);
  });

  it("CONTROL: a space's own with no organization's default has no note, and offers « choice »", () => {
    const organization = orgView({ connection_ids: null });
    expect(section([SHARED], [], { organization })).not.toContain(NOTE);
    expect(form([SHARED], { organization })?.offersChoice).toBe(true);
  });

  it("is never shown in a personal space", () => {
    const fixture = { organization: orgView(), personal: true };
    const html = section([SHARED], [], fixture);
    expect(html).not.toContain(NOTE);
    expect(html).not.toContain(INHERITED);
    expect(form([SHARED], fixture)?.offersChoice).toBe(true);
  });
});

describe("the organization's default, in « Tous les espaces »", () => {
  const AT_ORG = { overview: true } as const;
  const VENTES = {
    id: "spc_v",
    name: "Ventes",
    value: { connection_ids: [SHARED], enforce: false },
    can_reset: true,
  };

  it("reads the organization's: its connections as boxes, not the working space's", () => {
    const html = section([SHARED], [], { ...AT_ORG, organization: orgView({ enforce: true }) });
    expect(html).toMatch(
      new RegExp(`aria-checked="true"[^>]*data-testid="org-default-pick-${ORG_CONNECTION}"`),
    );
    expect(html).not.toContain(`org-default-pick-${SHARED}`);
    expect(html).toContain(settingsFr["integration.admin.orgDefault.connection.forced"]);
    expect(html).toContain(
      settingsFr["integration.admin.orgDefault.organization.clearsMemberChoices"],
    );
    expect(html).not.toContain(settingsFr["integration.admin.orgDefault.clearsMemberChoices"]);
  });

  it("says the integration is read in no team space on a 404", () => {
    const html = section([SHARED], [], { ...AT_ORG, organization: null });
    expect(html).toContain('data-testid="org-default-unreadable"');
    expect(html).not.toContain('data-testid="integration-default-section"');
  });

  it("saves on the organization's door, enforced or soft, and removes it there", async () => {
    const save = form([SHARED], { ...AT_ORG, organization: orgView() })!.save;
    const request = { params: { path: { scope: "@acme", name: "gmail" } } };
    for (const enforce of [true, false]) {
      const body = { connection_ids: [ORG_CONNECTION], enforce };
      expect(await sent("PUT", () => save(body))).toEqual([[ORG_DOOR, { ...request, body }]]);
    }
    expect(await sent("DELETE", () => save(null))).toEqual([[ORG_DOOR, request]]);
  });

  it("counts the spaces setting their own in the pill, only when there are some", () => {
    const pill = 'data-testid="overrides-pill"';
    expect(section([SHARED], [], { ...AT_ORG, organization: orgView() })).not.toContain(pill);
    expect(
      section([SHARED], [], { ...AT_ORG, organization: orgView({ overrides: [VENTES] }) }),
    ).toContain(pill);
  });

  it("returns the chosen spaces through `…/default/reset`, in one request", async () => {
    const note = form([SHARED], { ...AT_ORG, organization: orgView({ overrides: [VENTES] }) })!
      .note as { props: { reset: { reset: (spaceIds: string[]) => void } } };
    expect(await sent("POST", () => note.props.reset.reset(["spc_v", "spc_m"]))).toEqual([
      [
        "/api/org-integrations/{scope}/{name}/default/reset",
        {
          params: { path: { scope: "@acme", name: "gmail" } },
          body: { space_ids: ["spc_v", "spc_m"] },
        },
      ],
    ]);
  });
});

describe("an unread read the default depends on", () => {
  const FAILED = commonFr["error.generic"];

  it("in a team space with its own, an unread organization's default offers no « choice » to save on a guess", () => {
    const fixture = { organization: new Error("offline") };
    const html = section([SHARED], [], fixture);
    expect(html).toContain(FAILED);
    expect(html).not.toContain('data-testid="integration-default-section"');
    expect(form([SHARED], fixture)?.error).toBeInstanceOf(Error);
  });

  it("CONTROL: inheriting the organization's, the space reads none of it, so nothing fails", () => {
    const html = section([ORG_CONNECTION], [], {
      level: "organization",
      organization: new Error("offline"),
    });
    expect(html).not.toContain(FAILED);
    expect(html).toContain('data-testid="integration-default-section"');
  });

  it("at the organization's level, says the read failed instead of a greyed form", () => {
    const html = section([SHARED], [], { overview: true, organization: new Error("offline") });
    expect(html).toContain(FAILED);
    expect(html).not.toContain('data-testid="integration-default-section"');
  });
});

describe("an empty selection", () => {
  const PICK_BEFORE = settingsFr["integration.admin.orgDefault.pickBeforeMode"];

  it("at the organization's level with no default, picking « imposée » says nothing was unshared", () => {
    const fixture = { overview: true, organization: orgView({ connection_ids: null }) };
    const html = edited([], fixture, pickMode("forced"));
    expect(html).toContain(`data-testid="org-default-pick-${ORG_CONNECTION}"`);
    expect(html).not.toContain(PICK_BEFORE);
  });

  it("in a space with no default, picking « imposée » says nothing was unshared", () => {
    const html = edited([], { level: null }, pickMode("forced"));
    expect(html).toContain(`data-testid="org-default-pick-${SHARED}"`);
    expect(html).not.toContain(PICK_BEFORE);
  });

  it("unticking every shared member of a stored default says nothing was unshared", () => {
    const html = edited([SHARED], {}, tick([]));
    expect(html).not.toContain('data-testid="org-default-mode-locked"');
    expect(html).not.toContain(PICK_BEFORE);
  });
});

describe("an integration with no authentication method left", () => {
  it("in a team space inheriting the organization's default, shows nothing it could not remove", () => {
    const html = section([ORG_CONNECTION], [], { level: "organization", retiredAuth: true });
    expect(html).not.toContain('data-testid="integration-default-section"');
  });

  it("at the organization's level without a default, keeps the spaces' own reachable", () => {
    const html = section([SHARED], [], {
      overview: true,
      retiredAuth: true,
      organization: orgView({
        connection_ids: null,
        overrides: [
          {
            id: "spc_v",
            name: "Ventes",
            value: { connection_ids: [SHARED], enforce: false },
            can_reset: true,
          },
        ],
      }),
    });
    expect(html).toContain('data-testid="overrides-pill"');
  });
});

describe("the organization's default inherited by a team space", () => {
  it("is spoken of as the organization's, not the space's", () => {
    const html = section([GONE, ORG_CONNECTION], [], { level: "organization", enforce: true });
    expect(html).toContain(
      settingsFr["integration.admin.orgDefault.organization.unavailableWarning_one"],
    );
    expect(html).not.toContain(settingsFr["integration.admin.orgDefault.unavailableWarning_one"]);
    expect(html).toContain(
      settingsFr["integration.admin.orgDefault.organization.clearsMemberChoices"],
    );
    expect(html).not.toContain(settingsFr["integration.admin.orgDefault.clearsMemberChoices"]);
  });

  it("CONTROL: the space's own is spoken of as the space's", () => {
    const html = section([GONE, SHARED], [], { enforce: true });
    expect(html).toContain(settingsFr["integration.admin.orgDefault.unavailableWarning_one"]);
    expect(html).toContain(settingsFr["integration.admin.orgDefault.clearsMemberChoices"]);
  });
});

describe("the overrides pill without an organization's default", () => {
  it("names what a space returning to it gets: the members' choice", () => {
    const VENTES = {
      id: "spc_v",
      name: "Ventes",
      value: { connection_ids: [SHARED], enforce: false },
      can_reset: true,
    };
    const note = form([SHARED], {
      overview: true,
      organization: orgView({ connection_ids: null, overrides: [VENTES] }),
    })!.note as { props: { organization: { label: string } } };
    expect(note.props.organization.label).toBe(settingsFr["integration.admin.usage.choice"]);
  });
});

describe("a reader of the organization's default", () => {
  const READER = ["integrations:read", "integrations:configure"];
  const NONE_SHARED = orgView({ connections: [] });
  const ALL_GONE = orgView({ connection_ids: [GONE] });
  const at = (organization: OrgIntegrationDefaultView, permissions?: string[]) =>
    section([SHARED], [], { overview: true, organization, permissions });

  it("reads it without the sentences only a writer can act on", () => {
    const html = at(NONE_SHARED, READER);
    expect(html).toContain('data-testid="integration-default-section"');
    expect(html).not.toContain('role="combobox"');
    expect(html).not.toContain(settingsFr["integration.admin.orgPin.noPinnableConnections"]);
    expect(html).not.toContain('data-testid="org-default-drop-unavailable"');
    expect(at(ALL_GONE, READER)).not.toContain('data-testid="org-default-mode-locked"');
  });

  it("CONTROL: a writer is told how to fix it", () => {
    const html = at(NONE_SHARED);
    expect(html).toContain('role="combobox"');
    expect(html).toContain(settingsFr["integration.admin.orgPin.noPinnableConnections"]);
    expect(at(ALL_GONE)).toContain('data-testid="org-default-mode-locked"');
  });
});

describe("a write's reads", () => {
  const view = orgView({ connection_ids: [ORG_CONNECTION], enforce: true });
  const VENTES = {
    id: "spc_v",
    name: "Ventes",
    value: { connection_ids: [SHARED], enforce: false },
    can_reset: true,
  };

  it("a reset puts the organization's answer in its read and refreshes the spaces' reads only", async () => {
    const fixture = { overview: true, organization: orgView({ overrides: [VENTES] }) };
    const qc = seeded([SHARED], fixture);
    const note = form([SHARED], fixture, qc)!.note as {
      props: { reset: { reset: (spaceIds: string[]) => void } };
    };
    await sentWithReads("POST", () => note.props.reset.reset(["spc_v"]), {
      ...view,
      schedules_disabled_count: 0,
    });
    await waitFor(() => qc.getQueryState(SPACE_KEY)?.isInvalidated === true);
    expect(qc.getQueryData(ORG_KEY)).toEqual(view);
    expect(qc.getQueryState(ORG_KEY)?.isInvalidated).toBe(false);
  });

  it("a space's save refreshes the organization's read, and reads nothing itself", async () => {
    const fixture = { organization: orgView() };
    const qc = seeded([SHARED], fixture);
    const { save } = form([SHARED], fixture, qc)!;
    const { reads } = await sentWithReads("PUT", () =>
      save({ connection_ids: [SHARED], enforce: false }),
    );
    expect(qc.getQueryState(ORG_KEY)?.isInvalidated).toBe(true);
    expect(reads).toEqual([]);
  });

  it("the organization's save refreshes the space's read, and reads nothing itself", async () => {
    const fixture = { overview: true, organization: orgView() };
    const qc = seeded([SHARED], fixture);
    const { save } = form([SHARED], fixture, qc)!;
    const { reads } = await sentWithReads("PUT", () =>
      save({ connection_ids: [ORG_CONNECTION], enforce: false }),
    );
    expect(qc.getQueryState(SPACE_KEY)?.isInvalidated).toBe(true);
    expect(reads).toEqual([]);
  });
});

describe("the section's skeleton", () => {
  it("draws the usage column's help and note lines, so the loaded form does not shift", () => {
    const qc = seeded([SHARED], { overview: true });
    qc.removeQueries({ queryKey: ORG_KEY });
    const html = section([SHARED], [], { overview: true }, qc);
    // Two columns of a label and a field, then the help line and the note line.
    expect(html.match(/animate-pulse/g)?.length).toBe(6);
  });
});
