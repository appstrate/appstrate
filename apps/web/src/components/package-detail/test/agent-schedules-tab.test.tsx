// SPDX-License-Identifier: Apache-2.0

/** The schedules of an agent that gained a file field: they still run, and no other can be made. */

import { describe, expect, it } from "bun:test";
import type { EnrichedSchedule } from "@appstrate/shared-types";
import { reporter } from "../../../test/agent-detail.ts";
import { installThemeEnv } from "../../../test/theme-env.ts";

installThemeEnv({ location: { origin: "https://app.example.test" } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { packageDetailQueryOptions } = await import("../../../hooks/use-packages.ts");
const { scheduleKeys } = await import("../../../lib/query-keys.ts");
const { AgentSchedulesTab } = await import("../agent-tabs.tsx");
await i18nReady;
await i18n.changeLanguage("fr");

const PACKAGE_ID = "@acme/reporter";
const SCHEDULE = {
  id: "sched_1",
  packageId: PACKAGE_ID,
  spaceId: "spc_a",
  name: "Tournée du matin",
  enabled: true,
  cron_expression: "0 9 * * *",
  timezone: "UTC",
} as EnrichedSchedule;

function schedulesTab(schedules: EnrichedSchedule[], search?: string) {
  const qc = memberSpaceClient([testSpace("spc_a", ["agents:read", "schedules:write"])]);
  const { input, ...agent } = reporter({ active: true });
  const releve = { type: "string", format: "uri", contentMediaType: "text/csv" };
  qc.setQueryData(
    packageDetailQueryOptions("agent", { orgId: "org_1", spaceId: "spc_a" }, PACKAGE_ID).queryKey,
    { ...agent, input: { ...input, schema: { type: "object", properties: { releve } } } },
  );
  qc.setQueryData(scheduleKeys.listForAgent("org_1", "spc_a", PACKAGE_ID), schedules);
  return renderInSpace(<AgentSchedulesTab packageId={PACKAGE_ID} />, {
    spanning: false,
    queryClient: qc,
    search,
  });
}

describe("the schedules tab of an agent whose input has a file field", () => {
  const BLOCKED = "pas disponible pour les agents avec des fichiers en entrée";

  it("lists the schedules it has", () => {
    const html = schedulesTab([SCHEDULE]);
    expect(html).toContain("Tournée du matin");
    expect(html).not.toContain(BLOCKED);
  });

  it("says that none can be made when it has none, not when none matches", () => {
    expect(schedulesTab([])).toContain(BLOCKED);
    const unmatched = schedulesTab([SCHEDULE], "?agentScheduleSearch=soir");
    expect(unmatched).toContain("Aucune planification ne correspond à ces filtres.");
    expect(unmatched).not.toContain(BLOCKED);
  });
});
