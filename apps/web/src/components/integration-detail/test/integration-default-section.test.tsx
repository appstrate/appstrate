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
import { isValidElement, type ReactNode } from "react";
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
  /** The organization's read (none set by default), `null` for a 404. */
  organization?: OrgIntegrationDefaultView | null;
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
  qc.setQueryData(
    $api.queryOptions("get", ORG_DOOR, {
      params: { path: { scope: "@acme", name: "gmail" }, header: { "X-Org-Id": ORG_ID } },
    }).queryKey,
    organization,
  );
  return qc;
}

const inSpace = (fixture: Fixture) => ({
  overview: fixture.overview ?? false,
  orgId: ORG_ID,
  spaceId: SPACE_ID,
});

function section(
  storedIds: string[],
  pins: Fixture["pins"] = [],
  fixture: Omit<Fixture, "pins"> = {},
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
    { queryClient: seeded(storedIds, { ...fixture, pins }), ...inSpace(fixture) },
  );
}

/** The props the section hands its one editor (`DefaultForm`), read without rendering it. */
interface FormProps {
  stored: { connection_ids: string[]; enforce: boolean } | null;
  offersChoice: boolean;
  note: ReactNode;
  save: (value: { connection_ids: string[]; enforce: boolean } | null) => Promise<void>;
}

function form(storedIds: string[], fixture: Fixture): FormProps | undefined {
  let props: FormProps | undefined;
  const walk = (node: ReactNode): void => {
    if (!isValidElement<Record<string, unknown>>(node)) return;
    if ("offersChoice" in node.props) {
      props = node.props as unknown as FormProps;
      return;
    }
    if (typeof node.type === "function") walk((node.type as (p: unknown) => ReactNode)(node.props));
  };
  function Probe() {
    walk(<IntegrationDefaultSection packageId={INTEGRATION} />);
    return null;
  }
  renderInSpace(<Probe />, { queryClient: seeded(storedIds, fixture), ...inSpace(fixture) });
  return props;
}

/** Resolves once `done` holds, failing after a bounded number of turns. */
async function waitFor(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 100 && !done(); turn++) await Bun.sleep(1);
  expect(done()).toBe(true);
}

/** The requests `act` sends through `method`, every read answered empty. */
async function sent(method: "PUT" | "DELETE" | "POST", act: () => unknown): Promise<unknown[][]> {
  const write = spyOn(client, method).mockResolvedValue({
    data: { schedules_disabled_count: 0 },
  });
  const read = spyOn(client, "GET").mockResolvedValue({ data: undefined });
  try {
    void Promise.resolve(act()).catch(() => {});
    await waitFor(() => write.mock.calls.length > 0);
    return write.mock.calls;
  } finally {
    write.mockRestore();
    read.mockRestore();
  }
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
    const props = form([SHARED], { organization })!;
    expect(props.offersChoice).toBe(false);
    const onReset = (props.note as { props: { onReset: () => void } }).props.onReset;
    expect(await sent("DELETE", onReset)).toEqual([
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
