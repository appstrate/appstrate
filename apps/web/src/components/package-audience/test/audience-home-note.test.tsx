// SPDX-License-Identifier: Apache-2.0

/** The co-editing note points to membership (team home) or to the move (personal home). */

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudienceHomeNote } from "../audience-home-note.tsx";

await i18nReady;

describe("AudienceHomeNote", () => {
  it("offers the move, and no members link, for a personal home", () => {
    const html = render(
      <AudienceHomeNote personal onMoveHome={() => {}} onManageMembers={() => {}} />,
    );
    expect(html).toContain("Déplacer vers un espace d'équipe");
    expect(html).not.toContain("/workspace-settings/members");
  });

  it("links to the home space's members for a team home, with no move button", () => {
    const html = render(
      <AudienceHomeNote personal={false} onMoveHome={() => {}} onManageMembers={() => {}} />,
    );
    expect(html).toContain("Gérer les membres de l'espace d'origine");
    expect(html).toContain('href="/workspace-settings/members"');
    expect(html).not.toContain("Déplacer vers un espace d'équipe");
  });

  it("withholds the link from a caller who cannot enter the home space", () => {
    const html = render(<AudienceHomeNote personal={false} />);
    expect(html).not.toContain("/workspace-settings/members");
  });
});
