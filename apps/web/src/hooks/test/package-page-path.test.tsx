// SPDX-License-Identifier: Apache-2.0

/**
 * Where a link to a package leads (`usePackagePagePath`): an agent's or an integration's Studio
 * page, a skill's sheet, and no address at all for a sheet that does not open for the reader
 * (`useSheetOpens`), so no caller draws a link to a not-found page.
 */
import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { usePackagePagePath } = await import("../use-sheet-opens.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");

const SKILL = "@acme/notes";

/** The builder for a reader holding `permissions`, the library listing the skill when `listed`. */
function pagePath(permissions: string[], { listed = true }: { listed?: boolean } = {}) {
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
  renderInSpace(<Probe />, { overview: false, queryClient });
  return box.current!;
}

describe("usePackagePagePath", () => {
  it("leads to a skill's sheet when it opens for the reader", () => {
    expect(pagePath(["skills:read", "spaces:read"])("skill", SKILL)).toBe(
      "/o/acme/packages/@acme/notes",
    );
  });

  it("answers no address for a sheet the library does not list for the reader", () => {
    expect(pagePath(["skills:read", "spaces:read"], { listed: false })("skill", SKILL)).toBeNull();
  });

  it("answers no address for a sheet whose route refuses the reader", () => {
    expect(pagePath(["skills:read"])("skill", SKILL)).toBeNull();
  });

  it("leads to an agent's or an integration's Studio page, which asks no sheet", () => {
    const path = pagePath(["skills:read"], { listed: false });
    expect(path("agent", "@acme/reporter")).toBe("/o/acme/s/spc_a/agents/@acme/reporter");
    expect(path("integration", "@acme/crm")).toBe("/o/acme/s/spc_a/integrations/@acme/crm");
  });
});
