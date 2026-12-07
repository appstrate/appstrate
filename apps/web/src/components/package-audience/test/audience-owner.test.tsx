// SPDX-License-Identifier: Apache-2.0

// The owner atop « Accès »: the home and who may edit it, the members link, « Changer… ».

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { AudienceOwner, type OwnerSpace } from "../audience-owner.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const t = (key: string) => i18n.t(`settings:${key}`);
const MEMBERS = 'href="/workspace-settings/members"';
const [TITLE, CHANGE] = [t("audience.owner.title"), t("audience.owner.change")] as const;
const TEAM = t("packages.homeTeam");
const ORG = t("packages.homeOrg");
const PERSONAL = t("packages.homePersonal");
const TEAM_INTEGRATION = i18n.t("settings:packages.homeTeam", { context: "integration" });

const space = (overrides: Partial<Extract<OwnerSpace, { personal: boolean }>> = {}) => ({
  ...{ id: "spc_team", name: "Studio", personal: false, icon: null, color: null },
  ...{ isDefault: false, access: "member" as const, ...overrides },
});
const move = { onMoveHome: () => {}, onManageMembers: () => {} };
const members = { onManageMembers: () => {} };
const team = space();
const foreign = { personal: true, access: "none" as const };

// [case, owner, callbacks, rendered, absent]
const CASES: [string, OwnerSpace, object, string[], string[]][] = [
  [
    "team: editors, members link, change",
    team,
    move,
    [TITLE, "L'équipe Studio", TEAM, MEMBERS, CHANGE],
    [],
  ],
  ["no change for a reader who may not move it", team, members, [MEMBERS], [CHANGE]],
  ["default space: the organization's editors", space({ isDefault: true }), {}, [ORG], [TEAM]],
  [
    "personal home: private, no members link",
    space({ personal: true }),
    move,
    [PERSONAL, CHANGE],
    [MEMBERS],
  ],
  ["no members link without access to the home", team, {}, [], [MEMBERS]],
  ["an integration's pronoun", team, { type: "integration" }, [TEAM_INTEGRATION], [TEAM]],
  ["no editors sentence for a subject that is no package", team, { type: undefined }, [], [TEAM]],
  [
    "a name alone: no editors, no members",
    { name: "Coffre" },
    move,
    ["Coffre", CHANGE],
    [TEAM, MEMBERS],
  ],
  // An admin's view of a member's personal space, orphaned or not, says nothing of who edits.
  ["foreign personal home", space(foreign), {}, [], [PERSONAL]],
  [
    "orphaned personal home",
    space({ ...foreign, orphaned_at: "2026-11-01T00:00:00Z" }),
    {},
    [],
    [PERSONAL],
  ],
];

describe("AudienceOwner", () => {
  for (const [name, owner, callbacks, yes, no] of CASES) {
    it(name, () => {
      const html = render(<AudienceOwner space={owner} type="agent" {...callbacks} />);
      for (const text of yes) expect(html).toContain(text);
      for (const text of no) expect(html).not.toContain(text);
    });
  }
});
