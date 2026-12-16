// SPDX-License-Identifier: Apache-2.0

/**
 * The spaces an invitation assigns, named as the members table names a member's: the tiles, the
 * first space's name, the others counted, each space's role in the hover; a space the reader
 * cannot see named there without a tile, and the dash when it assigns none.
 */

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import type { components } from "../../api/schema";
import type { DataColumn } from "../data-table.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });
const { useInvitationColumns } = await import("../invitation-columns.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

type Invitation = components["schemas"]["OrgInvitationInfo"];

const invitation: Invitation = {
  id: "inv_1",
  email: "lea@example.test",
  role: "member",
  space_assignments: [],
  token: "tok",
  status: "pending",
  expiresAt: "2027-01-01T00:00:00Z",
  createdAt: "2026-12-01T00:00:00Z",
};

/** The « Espaces » cell of `invitation`, the reader reaching Atelier, Studio and Coffre. */
function spacesCell(assignments: { spaceId: string; space: string; role: string }[]): string {
  let columns: DataColumn<Invitation>[] = [];
  function Probe(): ReactElement | null {
    columns = useInvitationColumns({
      assignments: () => assignments,
      canEdit: false,
      isPending: false,
      onEdit: () => {},
      onCopyLink: () => {},
      onCancel: () => {},
      onReinvite: () => {},
    });
    return columns.length ? <>{columns.find((c) => c.id === "spaces")!.cell(invitation)}</> : null;
  }
  return renderInSpace(<Probe />, {
    spanning: false,
    queryClient: memberSpaceClient(["spc_a", "spc_b", "spc_c"].map((id) => testSpace(id, []))),
  });
}

describe("an invitation's spaces", () => {
  it("names the first space and its role after the tiles, counts the others, every role on hover", () => {
    const html = spacesCell([
      { spaceId: "spc_b", space: "Studio", role: "Opérateur" },
      { spaceId: "spc_c", space: "Coffre", role: "Admin" },
    ]);
    expect(html).toContain('title="Studio · Opérateur">Studio · Opérateur</span>');
    expect(html).toContain('aria-label="Studio · Opérateur, Coffre · Admin"');
    expect(html).toMatch(/>\+1<\/span>/);
    expect((html.match(/data-testid="space-tile-stack"/g) ?? []).length).toBe(1);
  });

  it("names a space the reader cannot see in the hover, without a tile", () => {
    const html = spacesCell([
      { spaceId: "spc_b", space: "Studio", role: "Opérateur" },
      { spaceId: "spc_hidden", space: "Espace indisponible", role: "Admin" },
    ]);
    expect(html).toContain('aria-label="Studio · Opérateur, Espace indisponible · Admin"');
    expect((html.match(/overflow-hidden @container/g) ?? []).length).toBe(1);
  });

  it("draws the dash for an invitation assigning no space", () => {
    expect(spacesCell([])).not.toContain("space-tile-stack");
  });
});
