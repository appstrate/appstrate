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

function renderUsage(agentIds: string[], listed: string[]): string {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read"], "Studio")]);
  queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), listed.map(agent));
  return renderInSpace(<PackageUsage agentIds={agentIds} />, {
    spanning: false,
    queryClient,
    rest: "dashboard",
  });
}

const unlistedNote = (count: number) =>
  i18nModule.default.t("packages.usageUnlisted", { ns: "agents", count });

describe("« Utilisé par »", () => {
  it("says how many dependents the reader's index does not list", () => {
    const html = renderUsage(["@acme/a", "@acme/b", "@acme/c"], ["@acme/a", "@acme/b", "@acme/x"]);
    expect(html).toContain(unlistedNote(1));
  });

  it("says nothing more when every dependent is listed", () => {
    const html = renderUsage(["@acme/a"], ["@acme/a"]);
    expect(html).not.toContain('data-testid="package-usage-unlisted"');
  });
});
