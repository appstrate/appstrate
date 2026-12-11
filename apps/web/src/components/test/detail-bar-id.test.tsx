// SPDX-License-Identifier: Apache-2.0

/**
 * A Studio package page's id line links to the package's sheet, for a reader the sheet opens for
 * (`spaces:read`, the catalogue's floor, and a library row) and for no one else.
 */
import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });
await i18nReady;
await i18n.changeLanguage("fr");

const { DetailBarId } = await import("../detail-bar.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { libraryItem } = await import("../../test/library-item.ts");

/** `listed`: the library lists the agent for the reader, as it does where they hold `agents:read` and `spaces:read`. */
function renderWith(permissions: string[], listed = true) {
  const queryClient = memberSpaceClient([testSpace("spc_a", permissions)]);
  queryClient.setQueryData(
    ["get", "/api/library", { params: { header: { "X-Org-Id": "org_1" } } }],
    {
      spaces: [],
      packages: {
        agent: listed ? [libraryItem({ id: "@acme/reporter", type: "agent" })] : [],
        skill: [],
        integration: [],
      },
    },
  );
  return renderInSpace(<DetailBarId id="@acme/reporter" />, { overview: false, queryClient });
}

describe("DetailBarId", () => {
  it("links to the sheet, named for what it opens, when the reader reaches the catalogue", () => {
    const html = renderWith(["agents:read", "spaces:read"]);
    expect(html).toContain('href="/o/acme/packages/@acme/reporter"');
    expect(html).toContain(`aria-label="${i18n.t("detail.viewInCatalogue", { ns: "common" })}"`);
  });

  it("draws no link when the sheet would refuse the reader", () => {
    const html = renderWith(["agents:read"]);
    expect(html).not.toContain("/o/acme/packages/");
    expect(html).toContain("@acme/reporter");
  });

  it("draws no link to a package the library does not list for the reader, whatever the route grants", () => {
    // A runner that holds `spaces:read` through a custom role: `agents:run` shows the agent in the
    // Studio, but the library lists a package only where `agents:read` holds.
    const html = renderWith(["agents:run", "spaces:read"], false);
    expect(html).not.toContain("/o/acme/packages/");
    expect(html).toContain("@acme/reporter");
  });
});
