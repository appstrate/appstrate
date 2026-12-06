// SPDX-License-Identifier: Apache-2.0

/**
 * The owner at the top of « Accès »: the home space and who may edit (the owning team's members,
 * or for the organization the default space's members and the admins, or the reader alone for a
 * personal home), the members link where the home takes members, and « Changer… » for a reader
 * who may move it. A home known by name alone says nothing of its members.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudienceOwner, type OwnerSpace } from "../audience-owner.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const t = (key: string) => i18n.t(`settings:${key}`);
const MEMBERS = 'href="/workspace-settings/members"';

const space = (overrides: Partial<Extract<OwnerSpace, { personal: boolean }>> = {}) => ({
  id: "spc_team",
  name: "Studio",
  personal: false,
  icon: null,
  color: null,
  isDefault: false,
  access: "member" as const,
  ...overrides,
});

describe("AudienceOwner", () => {
  it("names the team, its editors and its members link, and offers « Changer… »", () => {
    const html = render(
      <AudienceOwner space={space()} onMoveHome={() => {}} onManageMembers={() => {}} />,
    );
    expect(html).toContain(t("audience.owner.title"));
    expect(html).toContain("L'équipe Studio");
    expect(html).toContain(t("packages.homeTeam"));
    expect(html).toContain(MEMBERS);
    expect(html).toContain(t("audience.owner.change"));
  });

  it("withholds « Changer… » from a reader who may not move the home", () => {
    const html = render(<AudienceOwner space={space()} onManageMembers={() => {}} />);
    expect(html).not.toContain(t("audience.owner.change"));
    expect(html).toContain(MEMBERS);
  });

  it("calls the default space the organization, whatever its name, with its editors", () => {
    const html = render(<AudienceOwner space={space({ isDefault: true, name: "Général" })} />);
    expect(html).toContain("L'organisation");
    expect(html).not.toContain("Général");
    expect(html).toContain(t("packages.homeOrg"));
    expect(html).not.toContain(t("packages.homeTeam"));
  });

  it("says a personal home is private, with no members link", () => {
    const html = render(
      <AudienceOwner
        space={space({ personal: true })}
        onMoveHome={() => {}}
        onManageMembers={() => {}}
      />,
    );
    expect(html).toContain(t("packages.homePersonal"));
    expect(html).not.toContain(MEMBERS);
    expect(html).toContain(t("audience.owner.change"));
  });

  it("says nothing of who edits a personal home that is not the reader's own", () => {
    // An admin's view of a member's personal space, orphaned or not.
    for (const orphaned_at of [null, "2026-11-01T00:00:00Z"]) {
      const html = render(
        <AudienceOwner space={space({ personal: true, access: "none", orphaned_at })} />,
      );
      expect(html).not.toContain(t("packages.homePersonal"));
    }
  });

  it("withholds the link from a caller who cannot enter the home space", () => {
    expect(render(<AudienceOwner space={space()} />)).not.toContain(MEMBERS);
  });

  it("names a home known by name alone, without its editors or members", () => {
    const html = render(
      <AudienceOwner space={{ name: "Coffre" }} onMoveHome={() => {}} onManageMembers={() => {}} />,
    );
    expect(html).toContain("Coffre");
    expect(html).not.toContain(t("packages.homeTeam"));
    expect(html).not.toContain(MEMBERS);
    expect(html).toContain(t("audience.owner.change"));
  });
});
