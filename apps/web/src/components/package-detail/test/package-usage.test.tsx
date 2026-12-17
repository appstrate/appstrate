// SPDX-License-Identifier: Apache-2.0

/**
 * « Utilisé par »: the agents among the package's dependents the reader's index lists, and how many
 * of them it does not; under them, the other packages declaring it (a skill declaring a skill or an
 * integration), each opening its own sheet where that sheet opens for the reader.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackageUsage } = await import("../package-usage.tsx");
const { agentsKeys } = await import("../../../lib/query-keys.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { libraryItem } = await import("../../../test/library-item.ts");
const i18nModule = await import("../../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

const WRAPPER = { id: "@acme/wrapper-skill", display_name: "Enveloppe", type: "skill" as const };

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

function renderUsage(
  agentIds: string[],
  listed: string[],
  {
    packages = [],
    libraryLists = [],
  }: { packages?: (typeof WRAPPER)[]; libraryLists?: string[] } = {},
): string {
  const queryClient = memberSpaceClient([
    testSpace("spc_a", ["agents:read", "skills:read", "spaces:read"], "Studio"),
  ]);
  queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), listed.map(agent));
  queryClient.setQueryData(
    ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
    {
      spaces: [],
      packages: {
        agent: [],
        skill: libraryLists.map((id) => libraryItem({ id, type: "skill" })),
        integration: [],
      },
    },
  );
  return renderInSpace(<PackageUsage agentIds={agentIds} packages={packages} />, {
    spanning: false,
    queryClient,
    rest: "dashboard",
  });
}

const t = (key: string, options?: Record<string, unknown>) =>
  i18nModule.default.t(key, { ns: "agents", ...options });
const unlistedNote = (count: number) => t("packages.usageUnlisted", { count });

describe("« Utilisé par »", () => {
  it("says how many dependents the reader's index does not list", () => {
    const html = renderUsage(["@acme/a", "@acme/b", "@acme/c"], ["@acme/a", "@acme/b", "@acme/x"]);
    expect(html).toContain(unlistedNote(1));
  });

  it("says nothing more when every dependent is listed", () => {
    const html = renderUsage(["@acme/a"], ["@acme/a"]);
    expect(html).not.toContain('data-testid="package-usage-unlisted"');
  });

  it("counts only the agents among the dependents as ones the reader's index does not list", () => {
    const html = renderUsage(["@acme/a", "@acme/b"], ["@acme/a"], { packages: [WRAPPER] });
    expect(html).toContain(unlistedNote(1));
    expect(html).not.toContain(unlistedNote(2));
  });

  it("lists a skill declaring it, linking to its sheet, with no agents' empty state above it", () => {
    const html = renderUsage([], [], { packages: [WRAPPER], libraryLists: [WRAPPER.id] });
    const section = html.slice(html.indexOf('data-testid="package-usage-packages"'));
    expect(html).toContain(t("packages.usageDeclaringPackages"));
    expect(section).toContain(`href="/o/acme/packages/${WRAPPER.id}"`);
    expect(section).toContain(`>${WRAPPER.display_name}</a>`);
    expect(section).toContain(
      i18nModule.default.t("catalogue.sheet.type.skill", { ns: "settings" }),
    );
    expect(html).not.toContain(t("packages.noAgents"));
  });

  it("names a declaring package whose sheet does not open for the reader, with no link", () => {
    const html = renderUsage([], [], { packages: [WRAPPER] });
    const section = html.slice(html.indexOf('data-testid="package-usage-packages"'));
    expect(section).toContain(`>${WRAPPER.display_name}</span>`);
    expect(html).not.toContain(`href="/o/acme/packages/${WRAPPER.id}"`);
  });

  it("keeps the empty state when nothing declares it", () => {
    const html = renderUsage([], []);
    expect(html).toContain(t("packages.noAgents"));
    expect(html).not.toContain('data-testid="package-usage-packages"');
  });
});
