// SPDX-License-Identifier: Apache-2.0

/**
 * An agent's schedules, memory and configuration in « Tous les espaces »: the lists and the
 * figures cover every space the reader reaches, each row naming its space; a setting kept per
 * space shows no field there, only the way into a space. With a space selected, each is that
 * space's, unnamed.
 */

import { afterAll, describe, expect, it } from "bun:test";
import type {
  AgentMemoryItem,
  AgentPinnedSlotItem,
  EnrichedSchedule,
} from "@appstrate/shared-types";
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
const { ACROSS_SPACES, persistenceKeys, scheduleKeys } = await import("../../../lib/query-keys.ts");
const { formatDateField } = await import("../../../lib/format-date.ts");
const { AgentSchedulesTab, AgentMemoryTab } = await import("../../package-detail/agent-tabs.tsx");
const { AgentOverviewTab } = await import("../agent-overview-tab.tsx");
const { AgentConfigurationView } = await import("../agent-configuration-view.tsx");
const { AgentSettingsView } = await import("../agent-settings-view.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const READS = ["agents:read", "schedules:read", "persistence:read", "runs:read-all"];

/** The working space (Atelier, hidden in the mode), and Studio and Coffre where the agent runs. */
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
    proxy_id_override: null,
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

/** Renders `node` in Atelier, the mode on or off, with both the lists spanning spaces and Atelier's seeded. */
function renderIn(
  overview: boolean,
  node: React.ReactElement,
  initialEntries?: string[],
  spaces: readonly unknown[] = SPACES,
) {
  const qc = memberSpaceClient(spaces);
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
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
  return renderInSpace(node, { overview, queryClient: qc, initialEntries });
}

const SPACE_HEADER = i18n.t("table.column.space", { ns: "common" });

/** The value shown under an overview figure's label. */
function figure(html: string, label: string): string | null {
  const at = html.indexOf(`>${label}<`);
  if (at < 0) return null;
  return html.slice(at).match(/<dd[^>]*>(?:<[^>]+>)*([^<]*)</)?.[1] ?? null;
}

describe("the schedules sub-list", () => {
  it("lists every space's schedules in the mode, each naming its space and opening there", () => {
    const html = renderIn(true, <AgentSchedulesTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Tournée Studio");
    expect(html).toContain("Tournée Coffre");
    expect(html).not.toContain("Tournée Atelier");
    expect(html).toContain(SPACE_HEADER);
    expect(html).toContain("enterSpace=spc_b");
    expect(html).toContain("enterSpace=spc_c");
  });

  it("CONTROL: lists the working space's schedules out of the mode, no space named", () => {
    const html = renderIn(false, <AgentSchedulesTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Tournée Atelier");
    expect(html).not.toContain("Tournée Studio");
    expect(html).not.toContain(SPACE_HEADER);
    expect(html).not.toContain("enterSpace=");
  });
});

describe("the memory tab", () => {
  it("lists every space's memory in the mode, each row naming its space", () => {
    const html = renderIn(true, <AgentMemoryTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Note de Studio");
    expect(html).toContain("Note de Coffre");
    expect(html).not.toContain("Note d'Atelier");
    expect(html).toContain(SPACE_HEADER);
    expect(html).toContain(">Studio<");
    expect(html).toContain(">Coffre<");
  });

  it("CONTROL: lists the working space's memory out of the mode, no space named", () => {
    const html = renderIn(false, <AgentMemoryTab packageId={PACKAGE_ID} />);
    expect(html).toContain("Note d'Atelier");
    expect(html).not.toContain("Note de Studio");
    expect(html).not.toContain(SPACE_HEADER);
  });
});

describe("the overview's figures", () => {
  const t = (key: string) => i18n.t(key, { ns: "agents" });

  it("count the schedules and the memory of every space in the mode", () => {
    const html = renderIn(
      true,
      <AgentOverviewTab packageId={PACKAGE_ID} detail={DETAIL} isHistorical={false} />,
    );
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

  it("CONTROL: count the working space's out of the mode", () => {
    const html = renderIn(
      false,
      <AgentOverviewTab packageId={PACKAGE_ID} detail={DETAIL} isHistorical={false} />,
    );
    expect(figure(html, t("detail.overview.activeSchedules"))).toBe("1");
    expect(figure(html, t("schedule.paramNextRun"))).toEndWith(
      formatDateField("2026-12-03T09:00:00Z", "datetime", "UTC"),
    );
    expect(figure(html, t("detail.overview.archivedItems"))).toBe("1");
    expect(figure(html, t("detail.overview.pinnedItems"))).toBe("0");
  });
});

/** The markup of the note leading into a space (`SpaceSettingNotice`), or null. */
function spaceSettingNotice(html: string): string | null {
  const start = html.indexOf('data-testid="space-setting-notice"');
  if (start < 0) return null;
  const open = html.lastIndexOf("<div", start);
  const tag = /<(\/?)div\b[^>]*>/g;
  tag.lastIndex = open;
  let depth = 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return html.slice(open, tag.lastIndex);
  }
  return null;
}

/**
 * The markup of the configuration's space line: from its label's span to the line's own closing
 * tag, so an assertion on what the line holds is not met by a later part of the page.
 */
function configurationSpace(html: string): string | null {
  const label = i18n.t("detail.configuration.spaceLabel", { ns: "agents" });
  const marker = html.indexOf(`>${label}</span>`);
  if (marker < 0) return null;
  const start = html.lastIndexOf("<div", marker);
  const tag = /<(\/?)div\b[^>]*>/g;
  tag.lastIndex = start;
  let depth = 0;
  for (let match = tag.exec(html); match; match = tag.exec(html)) {
    depth += match[1] ? -1 : 1;
    if (depth === 0) return html.slice(start, tag.lastIndex);
  }
  return null;
}

describe("a space setting in the mode", () => {
  // Active in Atelier, the working space, and in Studio.
  const placedHere = {
    ...DETAIL,
    space_ids: ["spc_a", "spc_b"],
    read_space_ids: ["spc_a", "spc_b"],
    etag: null,
  };
  const t = (key: string, options?: Record<string, string>) =>
    i18n.t(key, { ns: "agents", ...options });
  const settings = (
    overview: boolean,
    section: string,
    detail: typeof placedHere = placedHere,
    spaces = SPACES,
  ) =>
    renderIn(
      overview,
      <AgentSettingsView
        packageId={PACKAGE_ID}
        detail={detail}
        isHistorical={false}
        versions={{ canRestore: false, canDelete: false }}
      />,
      [`/agents/@acme/reporter?agentSettings=${section}#settings`],
      spaces,
    );

  it("shows no field of any space: the note leads into the one granting it", () => {
    // Studio alone configures among the agent's active spaces: one click enters it.
    const html = settings(true, "model");
    const notice = spaceSettingNotice(html);
    expect(notice).toContain(t("detail.configuration.spaceOnly"));
    expect(notice).toContain(
      `>${t("detail.configuration.spaceChoiceIn", { space: "Studio" })}</button>`,
    );
    // Neither the working space's fields nor its name.
    expect(html).not.toContain(">Atelier<");
    expect(configurationSpace(html)).toBeNull();
    expect(html).toContain(t("detail.configuration.modelIntro"));
  });

  it("asks among several spaces granting it, the working one included", () => {
    const html = settings(true, "connections", placedHere, [
      testSpace("spc_a", [...READS, "integrations:read"]),
      ...SPACES.slice(1),
    ]);
    const notice = spaceSettingNotice(html);
    expect(notice).toContain(`>${t("detail.configuration.spaceChoice")}`);
    expect(notice).not.toContain(t("detail.configuration.spaceChoiceIn", { space: "Studio" }));
  });

  it("locks the section when no active space of the agent grants it", () => {
    const html = settings(true, "model", { ...placedHere, space_ids: ["spc_c"] });
    // Coffre, the one active space, does not configure: the section is locked in the rail.
    expect(spaceSettingNotice(html)).toBeNull();
    expect(html).toContain(t("detail.roleLimit.section"));
  });

  it("CONTROL: the section's own content with a space selected", () => {
    const html = settings(false, "connections", placedHere, [
      testSpace("spc_a", [...READS, "integrations:read"]),
      ...SPACES.slice(1),
    ]);
    expect(spaceSettingNotice(html)).toBeNull();
    expect(html).toContain(t("detail.configuration.connectionsDescription"));
  });

  it("CONTROL: the schedules, which span spaces, keep their list in the mode", () => {
    const html = renderIn(
      true,
      <AgentConfigurationView packageId={PACKAGE_ID} detail={DETAIL} section="schedules" />,
    );
    expect(spaceSettingNotice(html)).toBeNull();
    expect(configurationSpace(html)).toBeNull();
  });
});

describe("the settings rail when the hidden space refuses configuring", () => {
  // Atelier (working, hidden) reads but does not configure; Studio configures.
  const placedHere = {
    ...DETAIL,
    space_ids: ["spc_a", "spc_b"],
    read_space_ids: ["spc_a", "spc_b"],
    etag: null,
  };
  const settings = (overview: boolean) =>
    renderIn(
      overview,
      <AgentSettingsView
        packageId={PACKAGE_ID}
        detail={placedHere}
        isHistorical={false}
        versions={{ canRestore: false, canDelete: false }}
      />,
      ["/agents/@acme/reporter?agentSettings=model#settings"],
    );
  const t = (key: string, options?: Record<string, string>) =>
    i18n.t(key, { ns: "agents", ...options });

  it("leads into the space that grants the section, naming no refusal of the hidden one", () => {
    const html = settings(true);
    expect(spaceSettingNotice(html)).not.toBeNull();
    expect(html).not.toContain(t("detail.roleLimit.sectionIn", { space: "Atelier" }));
    expect(html).not.toContain(t("detail.roleLimit.section"));
  });

  it("never names the hidden space in its notice when the header does not show it", () => {
    // The files, read in the agent's placements; Atelier (hidden) refuses them and is none of them.
    const html = renderIn(
      true,
      <AgentSettingsView
        packageId={PACKAGE_ID}
        detail={{ ...DETAIL, etag: null }}
        isHistorical={false}
        versions={{ canRestore: false, canDelete: false }}
      />,
      ["/agents/@acme/reporter?agentSettings=files#settings"],
      [testSpace("spc_a", []), ...SPACES.slice(1)],
    );
    expect(html).not.toContain(t("detail.roleLimit.sectionIn", { space: "Atelier" }));
    expect(html).toContain(t("detail.configuration.pickSpaceHint"));
  });

  it("CONTROL: is a role limit out of the mode, the working space's verdict", () => {
    const html = settings(false);
    expect(html).toContain(t("detail.roleLimit.section"));
    expect(configurationSpace(html)).toBeNull();
  });
});
