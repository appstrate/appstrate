// SPDX-License-Identifier: Apache-2.0

/**
 * « Utilisé par »: the agents among the package's dependents the reader's index lists, and how many
 * of the organization's agents declaring it (`used_by_agents`) it does not. A dependent skill is no
 * agent.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageUsage } = await import("../package-usage.tsx");
const { agentsKeys } = await import("../../../lib/query-keys.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const agent = (id: string) => ({
  id,
  display_name: id,
  space_ids: ["spc_a"],
  home_space_id: "spc_a",
  source: "local",
  version: "1.0.0",
  running_runs: 0,
  unread_count: 0,
  integrations: [],
  inactive_required_integrations: [],
});

function renderUsage(agentIds: string[], agentCount: number, listed: string[]): string {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read"], "Studio")]);
  queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), listed.map(agent));
  return renderInSpace(<PackageUsage agentIds={agentIds} agentCount={agentCount} />, {
    spanning: false,
    queryClient,
    rest: "dashboard",
  });
}

const unlistedNote = (count: number) =>
  i18nModule.default.t("packages.usageUnlisted", { ns: "agents", count });

describe("« Utilisé par »", () => {
  it("says how many dependents the reader's index does not list", () => {
    const html = renderUsage(["@acme/a", "@acme/b", "@acme/c"], 3, [
      "@acme/a",
      "@acme/b",
      "@acme/x",
    ]);
    expect(html).toContain(unlistedNote(1));
  });

  it("says nothing more when every dependent is listed", () => {
    const html = renderUsage(["@acme/a"], 1, ["@acme/a"]);
    expect(html).not.toContain('data-testid="package-usage-unlisted"');
  });

  it("counts no dependent skill as an agent the reader cannot open", () => {
    const html = renderUsage(["@acme/wrapper-skill"], 0, []);
    expect(html).not.toContain(unlistedNote(1));
    expect(html).toContain(i18nModule.default.t("packages.noAgents", { ns: "agents" }));
  });
});
