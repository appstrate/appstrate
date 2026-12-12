// SPDX-License-Identifier: Apache-2.0

// The catalogue's rows lead to a page (the package's sheet): a link, unless the row acts in place.

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const { PackagesTable } = await import("../packages-table.tsx");
const { render } = await import("../../test/render.tsx");

const ITEMS = [
  { id: "@acme/notes", displayName: "Notes", type: "skill" as const },
  { id: "@acme/crm", displayName: "CRM", type: "integration" as const },
];
const NAME = {
  id: "name",
  header: "Nom",
  width: 200,
  cell: (item: { displayName: string }) => item.displayName,
};

describe("a catalogue row", () => {
  it("links to the address it is given, and falls back to its action without one", () => {
    const html = render(
      <PackagesTable
        tableId="test"
        items={ITEMS}
        columns={[NAME]}
        rowHref={(item) => (item.id === "@acme/notes" ? `/o/acme/packages/${item.id}` : undefined)}
        rowAction={() => {}}
        isLoading={false}
        failure={null}
      />,
      { initialEntries: ["/o/acme/catalogue/skill"] },
    );
    expect(html).toContain('href="/o/acme/packages/@acme/notes"');
    expect(html).not.toContain('href="/o/acme/packages/@acme/crm"');
  });
});
