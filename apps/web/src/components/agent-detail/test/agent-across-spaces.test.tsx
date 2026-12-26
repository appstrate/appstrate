// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's schedules, memory and configuration in « Tous les espaces »: the lists and the
 * figures cover every space the reader reaches, each row naming its space; the configuration is
 * the organization's level, never asking for a space. With a space selected, each is that space's.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type {
  AgentMemoryItem,
  AgentPinnedSlotItem,
  EnrichedSchedule,
} from "@appstrate/shared-types";
import type { StudioRest } from "../../../lib/addresses.ts";
import { reporter } from "../../../test/agent-detail.ts";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { origin: "https://app.example.test" },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
});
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

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../../hooks/use-packages.ts");
const { $api } = await import("../../../api/client.ts");
const { ACROSS_SPACES, packageKeys, persistenceKeys, scheduleKeys } =
  await import("../../../lib/query-keys.ts");
const { formatDateField } = await import("../../../lib/format-date.ts");
const { AgentSchedulesTab, AgentMemoryTab } = await import("../../package-detail/agent-tabs.tsx");
const { AgentOverviewTab } = await import("../agent-overview-tab.tsx");
const { AgentConfigurationView } = await import("../agent-configuration-view.tsx");
const { AgentConfigurationRail } = await import("../agent-configuration-rail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const READS = ["agents:read", "schedules:read", "persistence:read", "runs:read-all"];

/** The working space (Atelier, hidden across spaces), and Studio and Coffre where the agent runs. */
const SPACES = [
  testSpace("spc_a", READS),
  testSpace("spc_b", [
    ...READS,
    "agents:configure",
    "integrations:read",
    "schedules:write",
    "persistence:delete",
  ]),
  testSpace("spc_c", READS),
];

const DETAIL = reporter({ active: true });
const LAST_RUN = {
  id: "run_1",
  status: "success",
  answered: false,
  message_field: null,
  of_assistant: false,
  started_at: "2026-11-01T00:00:00Z",
  duration: 1,
};

function schedule(id: string, spaceId: string, nextRunAt: string): EnrichedSchedule {
  return {
    id,
    packageId: PACKAGE_ID,
    userId: "u_1",
    endUserId: null,
    orgId: "org_1",
    spaceId,
    name: `Tournée ${SPACES.find((s) => s.id === spaceId)?.name}`,
    enabled: true,
    disabled_reason: null,
    cron_expression: "0 9 * * *",
    timezone: "UTC",
    input: null,
    generation_config_override: null,
    model_id_override: null,
    version_override: null,
    connection_overrides: null,
    dependency_overrides: null,
    last_run_at: null,
    next_run_at: nextRunAt,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
    agent_name: "Rapporteur",
    actor_name: "Ursule",
    actor_type: "user",
    running_runs: 0,
    last_run_number: 0,
    unread_count: 0,
  };
}

const memory = (id: number, spaceId: string, content: string): AgentMemoryItem => ({
  id,
  content,
  runId: null,
  actor_type: "shared",
  actor_id: null,
  createdAt: "2026-11-10T00:00:00Z",
  spaceId,
});

const pinned = (id: number, spaceId: string): AgentPinnedSlotItem => ({
  id,
  key: `slot_${id}`,
  content: "épinglé",
  runId: null,
  actor_type: "shared",
  actor_id: null,
  createdAt: "2026-11-10T00:00:00Z",
  updatedAt: "2026-11-10T00:00:00Z",
  spaceId,
});

/** Renders `node` in Atelier, spanning spaces or not, with both the lists spanning spaces and Atelier's seeded. */
function renderIn(
  overview: boolean,
  node: React.ReactElement,
  /** `spaceId`: the space the page reads the agent in (`ReadSpaceProvider`), `spc_a` by default. */
  at?: { rest: StudioRest; search?: string; spaceId?: string },
  spaces: readonly unknown[] = SPACES,
) {
  const qc = memberSpaceClient(spaces);
  qc.setQueryData(
    packageDetailQueryOptions(
      "agent",
      { orgId: "org_1", spaceId: at?.spaceId ?? "spc_a" },
      PACKAGE_ID,
    ).queryKey,
    DETAIL,
  );
  // Across spaces: one schedule and one memory of each kind in Studio and Coffre.
  qc.setQueryData(scheduleKeys.listForAgent("org_1", ACROSS_SPACES, PACKAGE_ID), [
    schedule("sched_b", "spc_b", "2026-12-02T09:00:00Z"),
    schedule("sched_c", "spc_c", "2026-12-01T09:00:00Z"),
  ]);
  qc.setQueryData(
    persistenceKeys.list("org_1", ACROSS_SPACES, "agent-memories", PACKAGE_ID, { kind: "memory" }),
    [memory(1, "spc_b", "Note de Studio"), memory(2, "spc_c", "Note de Coffre")],
  );
  qc.setQueryData(
    persistenceKeys.list("org_1", ACROSS_SPACES, "agent-pinned", PACKAGE_ID, { kind: "pinned" }),
    [pinned(3, "spc_b"), pinned(4, "spc_c")],
  );
  // Atelier's own: one schedule, one memory.
  qc.setQueryData(scheduleKeys.listForAgent("org_1", "spc_a", PACKAGE_ID), [
    schedule("sched_a", "spc_a", "2026-12-03T09:00:00Z"),
  ]);
  qc.setQueryData(
    persistenceKeys.list("org_1", "spc_a", "agent-memories", PACKAGE_ID, { kind: "memory" }),
    [memory(5, "spc_a", "Note d'Atelier")],
  );
  qc.setQueryData(
    persistenceKeys.list("org_1", "spc_a", "agent-pinned", PACKAGE_ID, { kind: "pinned" }),
    [],
  );
  return renderInSpace(node, { spanning: overview, queryClient: qc, ...at });
}

const SPACE_HEADER = i18n.t("table.column.space", { ns: "common" });

/** The value shown under an overview figure's label. */
function figure(html: string, label: string): string | null {
  const at = html.indexOf(`>${label}<`);
  if (at < 0) return null;
  return html.slice(at).match(/<dd[^>]*>(?:<[^>]+>)*([^<]*)</)?.[1] ?? null;
}

describe("the schedules sub-list", () => {
  it("lists every space's schedules spanning spaces, each naming its space and opening there", () => {
    const html = renderIn(true, <AgentSchedulesTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Tournée Studio");
    expect(html).toContain("Tournée Coffre");
    expect(html).not.toContain("Tournée Atelier");
    expect(html).toContain(SPACE_HEADER);
    // A schedule is one space's: its page opens under « Tous les espaces », which finds the space.
    expect(html).toContain('href="/o/acme/s/all/schedules/sched_b"');
    expect(html).toContain('href="/o/acme/s/all/schedules/sched_c"');
  });

  it("CONTROL: lists the working space's schedules in one space, no space named", () => {
    const html = renderIn(false, <AgentSchedulesTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Tournée Atelier");
    expect(html).not.toContain("Tournée Studio");
    expect(html).not.toContain(SPACE_HEADER);
  });
});

describe("the memory tab", () => {
  it("lists every space's memory spanning spaces, each row naming its space", () => {
    const html = renderIn(true, <AgentMemoryTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Note de Studio");
    expect(html).toContain("Note de Coffre");
    expect(html).not.toContain("Note d'Atelier");
    expect(html).toContain(SPACE_HEADER);
    expect(html).toContain(">Studio<");
    expect(html).toContain(">Coffre<");
  });

  it("CONTROL: lists the working space's memory in one space, no space named", () => {
    const html = renderIn(false, <AgentMemoryTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Note d'Atelier");
    expect(html).not.toContain("Note de Studio");
    expect(html).not.toContain(SPACE_HEADER);
  });
});

describe("the overview's figures", () => {
  const t = (key: string) => i18n.t(key, { ns: "agents" });

  it("count the schedules and the memory of every space spanning spaces", () => {
    const html = renderIn(true, <AgentOverviewTab packageId={PACKAGE_ID} detail={DETAIL} />);
    expect(figure(html, t("detail.overview.activeSchedules"))).toBe("2");
    expect(figure(html, t("detail.overview.archivedItems"))).toBe("2");
    expect(figure(html, t("detail.overview.pinnedItems"))).toBe("2");
    // The soonest fire among them: Coffre's, on 1 December — not Studio's (2nd), nor the hidden
    // working space's (3rd). The figure leads with how soon, which moves with the clock: the date
    // it ends on is the one that names the schedule.
    const nextRun = figure(html, t("schedule.paramNextRun"));
    expect(nextRun).toMatch(/^(dans|maintenant) /);
    expect(nextRun).toEndWith(formatDateField("2026-12-01T09:00:00Z", "datetime", "UTC"));
    expect(nextRun).not.toEndWith(formatDateField("2026-12-02T09:00:00Z", "datetime", "UTC"));
  });

  it("say of a last run that asked whether it still waits", () => {
    const badge = (answered: boolean) => {
      const last_run = { ...LAST_RUN, status: "input_required", answered };
      const detail = { ...DETAIL, last_run };
      return renderIn(false, <AgentOverviewTab packageId={PACKAGE_ID} detail={detail} />);
    };
    expect(badge(false)).toContain("en attente de réponse");
    expect(badge(true)).toContain("question posée");
    expect(badge(true)).not.toContain("en attente de réponse");
  });

  it("say of a last run that went well what its own version makes of it, not the saved agent", () => {
    const badge = (ran: string | null, saved: string | null) => {
      const last_run = { ...LAST_RUN, message_field: ran };
      const detail = { ...DETAIL, message_field: saved, last_run };
      return renderIn(false, <AgentOverviewTab packageId={PACKAGE_ID} detail={detail} />);
    };
    const success = i18n.t("status.success", { ns: "common" });
    expect(badge(null, "request")).toContain(success);
    expect(badge("request", null)).not.toContain(success);
  });

  it("CONTROL: count the working space's in one space", () => {
    const html = renderIn(false, <AgentOverviewTab packageId={PACKAGE_ID} detail={DETAIL} />);
    expect(figure(html, t("detail.overview.activeSchedules"))).toBe("1");
    expect(figure(html, t("schedule.paramNextRun"))).toEndWith(
      formatDateField("2026-12-03T09:00:00Z", "datetime", "UTC"),
    );
    expect(figure(html, t("detail.overview.archivedItems"))).toBe("1");
    expect(figure(html, t("detail.overview.pinnedItems"))).toBe("0");
  });
});

describe("the configuration view", () => {
  const t = (key: string) => i18n.t(key, { ns: "agents" });

  const GMAIL = "@acme/gmail";
  const withGmail = reporter({
    active: true,
    dependencies: {
      skills: [],
      integrations: [{ id: GMAIL, version: "1.0.0", tools: undefined, scopes: undefined }],
    },
  });
  /** The configuration's Connexions across spaces, the organization's index and pin of Gmail read. */
  function connectionsIn(spaces: readonly unknown[]) {
    const qc = memberSpaceClient(spaces);
    qc.setQueryData(packageKeys.list("integrations", "org_1", ACROSS_SPACES), [
      { id: GMAIL, name: "Gmail", authenticated: true },
    ]);
    qc.setQueryData(
      $api.queryOptions("get", "/api/org-integrations/{scope}/{name}/pins/{agentPackageId}", {
        params: {
          path: { scope: "@acme", name: "gmail", agentPackageId: PACKAGE_ID },
          header: { "X-Org-Id": "org_1" },
        },
      }).queryKey,
      {
        connection_ids: ["c_1"],
        allow_additional_connections: false,
        overrides: [],
        connections: [{ id: "c_1", label: "Équipe", owner_name: null }],
      },
    );
    return renderInSpace(
      <AgentConfigurationView packageId={PACKAGE_ID} detail={withGmail} section="connections" />,
      { spanning: true, queryClient: qc },
    );
  }
  const MENU = `aria-label="${t("detail.connectionsTable.rowActions").replace("{{integration}}", "Gmail")}"`;

  it("edits the organization's connections across spaces, saying where they apply", () => {
    const html = connectionsIn([
      testSpace("spc_a", [...READS, "integrations:read", "org-integrations:configure"]),
      ...SPACES.slice(1),
    ]);
    expect(html).toContain(t("detail.configuration.connectionsOrganization"));
    expect(html).not.toContain(t("detail.configuration.connectionsDescription"));
    expect(html).toContain('data-testid="organization-pin"');
    expect(html).toContain(">Équipe<");
    expect(html).toContain(MENU);
  });

  it("reads them as text without org-integrations:configure", () => {
    const html = connectionsIn([
      testSpace("spc_a", [...READS, "integrations:read"]),
      ...SPACES.slice(1),
    ]);
    expect(html).toContain(">Équipe<");
    expect(html).not.toContain(MENU);
  });

  it("CONTROL: shows the working space's connections in one space", () => {
    const html = renderIn(
      false,
      <AgentConfigurationView packageId={PACKAGE_ID} detail={DETAIL} section="connections" />,
    );
    expect(html).toContain(t("detail.configuration.connectionsDescription"));
    expect(html).not.toContain(t("detail.configuration.connectionsOrganization"));
  });
});

describe("the Configuration rail in « Tous les espaces »", () => {
  // Atelier (working, hidden) reads but does not configure; Studio configures. The reader holds a
  // role in each, so a refusal may name it.
  const VIEWER = { preset_role: "viewer", name: "viewer" };
  const BUILDER = { preset_role: "builder", name: "builder" };
  const withRole = <S extends object>(space: S, role = VIEWER) => ({ ...space, role });
  const ROLED = SPACES.map((space) => withRole(space));
  const placedHere = {
    ...DETAIL,
    space_ids: ["spc_a", "spc_b"],
    read_space_ids: ["spc_a", "spc_b"],
    etag: null,
  };
  const settings = (
    overview: boolean,
    section = "model",
    spaces: readonly unknown[] = ROLED,
    detail = placedHere,
    readSpace?: string,
  ) =>
    renderIn(
      overview,
      <AgentConfigurationRail packageId={PACKAGE_ID} detail={detail} />,
      {
        rest: "agents/@acme/reporter",
        search: `?section=${section}#configuration`,
        spaceId: readSpace,
      },
      spaces,
    );
  const t = (key: string) => i18n.t(key, { ns: "agents" });
  const escape = (text: string) => text.replace(/'/g, "&#x27;");
  // What a section refused by the role says, whichever role and space it names.
  const REFUSED = escape(t("detail.roleLimit.section").split("{{role}} ")[1]!);

  it("opens a space setting where some space of the agent's configures it, without asking for one", () => {
    const html = settings(true);
    expect(html).toContain(escape(t("detail.configuration.modelIntro")));
    expect(html).not.toContain(REFUSED);
  });

  it("opens it to whoever sets the organization's level, configuring it in no space", () => {
    const html = settings(true, "model", [
      withRole(testSpace("spc_a", [...READS, "org-agents:configure"])),
      withRole(testSpace("spc_b", READS)),
    ]);
    expect(html).not.toContain(REFUSED);
  });

  it("never blames the role of a read-only placement that holds the setting's permission", () => {
    // Active in Coffre only, which does not configure; Studio, the page's space (the home), only
    // reads the agent there, and its role (Créateur) does configure.
    const html = settings(
      true,
      "model",
      [ROLED[0], withRole(testSpace("spc_b", [...READS, "agents:configure"]), BUILDER), ROLED[2]],
      { ...placedHere, space_ids: ["spc_c"], read_space_ids: ["spc_b", "spc_c"] },
      // The page reads the agent in its home, Studio (`usePackageReadSpace`).
      "spc_b",
    );
    expect(html).not.toContain("Votre rôle");
    expect(html).toContain("Indisponible dans Studio.");
  });

  it("names no role in a space where the reader holds none", () => {
    const html = settings(false, "model", SPACES);
    expect(html).not.toContain("Votre rôle");
    expect(html).toContain("Indisponible dans Atelier.");
  });

  it("CONTROL: is a role limit in one space, the working space's verdict, unnamed", () => {
    const html = settings(false);
    expect(html).toContain(
      "Votre rôle (Lecteur) ne donne pas accès à cette section. Demandez à un administrateur de l'espace.",
    );
    expect(html).toContain('href="/o/acme/me/access?spaceRights=spc_a"');
  });
});
