// SPDX-License-Identifier: Apache-2.0

/**
 * The note says who may edit: the owning team's members, or for the organization the default
 * space's members and the admins; a personal home offers the transfer instead.
 */

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudienceHomeNote } from "../audience-home-note.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const t = (key: string) => i18n.t(`settings:${key}`);

describe("AudienceHomeNote", () => {
  it("offers the transfer, and no members link, for a personal home", () => {
    const html = render(
      <AudienceHomeNote owner="personal" onMoveHome={() => {}} onManageMembers={() => {}} />,
    );
    expect(html).toContain(t("packages.homePersonal"));
    expect(html).toContain(t("packages.homePersonalMove"));
    expect(html).not.toContain("/workspace-settings/members");
  });

  it("names the team's editors and links to its members, with no transfer button", () => {
    const html = render(
      <AudienceHomeNote owner="team" onMoveHome={() => {}} onManageMembers={() => {}} />,
    );
    expect(html).toContain(t("packages.homeTeam"));
    expect(html).toContain(t("packages.homeManageMembers"));
    expect(html).toContain('href="/workspace-settings/members"');
    expect(html).not.toContain(t("packages.homePersonalMove"));
  });

  it("names the default space's editors and the admins for the organization", () => {
    const html = render(<AudienceHomeNote owner="organization" onManageMembers={() => {}} />);
    expect(html).toContain(t("packages.homeOrg"));
    expect(html).not.toContain(t("packages.homeTeam"));
  });

  it("withholds the link from a caller who cannot enter the home space", () => {
    const html = render(<AudienceHomeNote owner="team" />);
    expect(html).not.toContain("/workspace-settings/members");
  });
});
