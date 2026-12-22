// SPDX-License-Identifier: Apache-2.0

/**
 * Where a link to a package leads (`usePackagePagePath`): its Studio page in the page's scope,
 * whatever its type, and no address at all where that page does not open for the reader
 * (`useCanReach`), so no caller draws a link to a not-found page.
 */
import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { usePackagePagePath } = await import("../use-sheet-opens.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");

const SKILL = "@acme/notes";

/** The builder for a reader holding `permissions`, the library listing the skill when `listed`. */
function pagePath(
  permissions: string[],
  { listed = true, spanning = false }: { listed?: boolean; spanning?: boolean } = {},
) {
  const box: { current?: ReturnType<typeof usePackagePagePath> } = {};
  const Probe = () => {
    box.current = usePackagePagePath();
    return null;
  };
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  queryClient.setQueryData(
    ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
    {
      spaces: [],
      packages: {
        agent: [],
        skill: listed ? [libraryItem({ id: SKILL, type: "skill" })] : [],
        integration: [],
      },
    },
  );
  renderInSpace(<Probe />, { spanning, queryClient, readSpace: false });
  return box.current!;
}

describe("usePackagePagePath", () => {
  it("leads to a skill's Studio page for a reader its route admits", () => {
    expect(pagePath(["skills:read"])("skill", SKILL)).toBe("/o/acme/s/spc_a/skills/@acme/notes");
  });

  it("answers no address for a page whose route refuses the reader", () => {
    expect(pagePath(["agents:read"])("skill", SKILL)).toBeNull();
    expect(pagePath(["skills:read"])("agent", "@acme/reporter")).toBeNull();
  });

  it("leads to an agent's or an integration's Studio page, which asks no sheet", () => {
    const path = pagePath(["agents:read", "integrations:read"], { listed: false });
    expect(path("agent", "@acme/reporter")).toBe("/o/acme/s/spc_a/agents/@acme/reporter");
    expect(path("integration", "@acme/crm")).toBe("/o/acme/s/spc_a/integrations/@acme/crm");
  });

  it("leads under « Tous les espaces » to the page across spaces", () => {
    expect(pagePath(["skills:read"], { spanning: true })("skill", SKILL)).toBe(
      "/o/acme/s/all/skills/@acme/notes",
    );
  });

  it("leads to the page in a row's space, none where that space does not open it", () => {
    const path = pagePath(["agents:read"], { spanning: true });
    expect(path("agent", "@acme/reporter", "spc_a")).toBe("/o/acme/s/spc_a/agents/@acme/reporter");
    expect(path("agent", "@acme/reporter", "spc_z")).toBeNull();
  });
});
