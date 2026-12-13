// SPDX-License-Identifier: Apache-2.0

/**
 * « Utilisé par »: the package's dependents the reader's index lists, and how many others of the
 * organization's it does not, counted from the dependents themselves (the package detail's
 * `agents`), never from the library's `used_by_agents`, which counts declarations.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageUsage } = await import("../package-usage.tsx");
const { ACROSS_SPACES, agentsKeys } = await import("../../../lib/query-keys.ts");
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

function renderUsage(agentIds: string[], listed: string[], spanning = false): string {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read"], "Studio")]);
  queryClient.setQueryData(
    agentsKeys.list("org_1", spanning ? ACROSS_SPACES : "spc_a"),
    listed.map(agent),
  );
  return renderInSpace(<PackageUsage agentIds={agentIds} />, {
    spanning,
    queryClient,
    rest: "dashboard",
    readSpace: false,
  });
}

const note = (key: string, count: number) => i18nModule.default.t(key, { ns: "agents", count });

describe("« Utilisé par »", () => {
  it("says how many dependents the space's index does not list: they are in other spaces", () => {
    const html = renderUsage(["@acme/a", "@acme/b", "@acme/c"], ["@acme/a", "@acme/b", "@acme/x"]);
    expect(html).toContain(note("packages.usageElsewhere", 1));
  });

  it("across spaces, says how many are in spaces the reader does not open", () => {
    const html = renderUsage(["@acme/a", "@acme/b"], ["@acme/a"], true);
    expect(html).toContain(note("packages.usageUnlisted", 1));
  });

  it("says nothing more when every dependent is listed", () => {
    const html = renderUsage(["@acme/a"], ["@acme/a"]);
    expect(html).not.toContain('data-testid="package-usage-unlisted"');
  });
});
