// SPDX-License-Identifier: Apache-2.0

/** The connections list opens on a header carrying the page's add action, as the requests list does. */
import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

installSpaStorage({
  location: { origin: "http://localhost", pathname: "/o/acme/s/spc_a/dashboard" },
});
await i18nReady;
await i18n.changeLanguage("fr");

const { ConnectionsTable } = await import("../connections-table.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

const SOURCES = [
  {
    spaceId: "spc_a",
    detail: {
      manifest: {},
      auths: [{ auth_key: "primary", type: "api_key", connections: [] }],
    },
  },
] as unknown as Parameters<typeof ConnectionsTable>[0]["sources"];

function renderTable(headerAction?: React.ReactNode) {
  return renderInSpace(
    <ConnectionsTable
      packageId="@acme/gmail"
      sources={SOURCES}
      spanning={false}
      headerAction={headerAction}
    />,
    {
      overview: false,
      queryClient: memberSpaceClient([testSpace("spc_a", ["integrations:read"])]),
    },
  );
}

describe("ConnectionsTable header", () => {
  it("titles the list and carries the add action", () => {
    const html = renderTable(<button data-testid="add-connection-section">Ajouter</button>);
    expect(html).toContain(i18n.t("integration.connection.tableLabel", { ns: "settings" }));
    // Above the toolbar, as the requests list's button is above its table.
    expect(html.indexOf('data-testid="add-connection-section"')).toBeLessThan(
      html.indexOf("<input"),
    );
  });

  it("keeps the title when no add action is offered", () => {
    const html = renderTable();
    expect(html).toContain("<h4");
    expect(html).not.toContain("add-connection-section");
  });
});
