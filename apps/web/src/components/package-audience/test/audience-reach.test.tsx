// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../../test/testid-walker.tsx";
import type { AudienceSpaceRow } from "../../../lib/audience-spaces.ts";
import { AudienceReach, type HomeListed } from "../audience-reach.tsx";
import settingsFr from "../../../locales/fr/settings.json";
import commonFr from "../../../locales/fr/common.json";

await i18nReady;
await i18n.changeLanguage("fr");

/** `here` and `checked` follow the plan's own rule; a row overrides them only to state a case. */
const space = (id: string, o: Partial<AudienceSpaceRow> = {}): AudienceSpaceRow => {
  const after = o.after ?? "absent";
  return {
    ...{ id, name: id, member: true, after, verb: "activate", refusal: null },
    ...{ write: null, joins: false, removable: false, here: id === "spc_live", home: false },
    checked: after === "active" || after === "viaOffer" || after === "awaitingMembers",
    ...o,
  };
};

const EVERYONE = { all_personal_spaces: true, all_team_spaces: true };

const ROWS = [
  space("spc_live"),
  space("spc_locked", { verb: null, refusal: "notOffered" }),
  space("spc_shared", { after: "awaitingMembers", verb: "share", write: "share" }),
  space("spc_running", { after: "active", verb: "deactivate", removable: true }),
  space("spc_off", { after: "off", verb: "activate", removable: true }),
  space("spc_marked", { after: "absent", verb: "deactivate", write: "remove", removable: true }),
  space("spc_via", { after: "viaOffer" }),
  space("spc_unticked", { after: "off", verb: "deactivate", write: "deactivate" }),
  space("spc_locked_off", { after: "off", verb: null, refusal: "runtimeBound" }),
];

type Props = Parameters<typeof AudienceReach>[0];

function props(o: Partial<Props> = {}): Props {
  return {
    plan: {
      rows: ROWS,
      chosen: { all_personal_spaces: true, all_team_spaces: false },
      switchedOff: 0,
      offerShown: true,
      offerOnly: false,
      homeRuns: false,
    },
    type: "agent",
    offerEditable: true,
    hint: () => "hint",
    onPersonalChange: () => {},
    onModeChange: () => {},
    onToggle: () => {},
    onMarkRemoval: () => {},
    ...o,
  };
}

function controls(o: Partial<Props> = {}): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  function Probe() {
    items = elementsByTestId(AudienceReach(props(o)));
    return null;
  }
  render(<Probe />);
  return items;
}

const count = (html: string, text: string) => html.split(text).length - 1;
const html = (o: Partial<Props> = {}) => render(<AudienceReach {...props(o)} />);

describe("AudienceReach", () => {
  it("ticks a row that runs the package or waits, locks one without a verb or marked for removal, and reports a tick with its space", () => {
    const toggles: [string, boolean][] = [];
    const found = controls({ onToggle: (id, active) => toggles.push([id, active]) });
    const rowState = (key: "checked" | "disabled") =>
      ROWS.filter((row) => found.get(`audience-space-${row.id}`)?.[key]).map((row) => row.id);
    expect(rowState("checked")).toEqual(["spc_shared", "spc_running", "spc_via"]);
    expect(rowState("disabled")).toEqual(["spc_locked", "spc_marked", "spc_locked_off"]);
    (found.get("audience-space-spc_live")?.onCheckedChange as (on: boolean) => void)(true);
    expect(toggles).toEqual([["spc_live", true]]);
  });

  it("notes what a tick cannot say, once each, and marks the working space once", () => {
    const all = html();
    expect(count(all, settingsFr["audience.space.awaitingMembers"])).toBe(1);
    expect(count(all, settingsFr["audience.space.removedOnSave"])).toBe(1);
    expect(count(all, commonFr["library.notOffered"])).toBe(1);
    expect(count(all, `>${commonFr["library.runtimeBound"]}<`)).toBe(1);
    expect(count(all, ">hint<")).toBe(2);
    expect(html({ type: "integration" })).toContain(
      settingsFr["audience.space.removedOnSave_integration"],
    );
    expect(count(all, `>${settingsFr["reach.here"]}<`)).toBe(1);
  });

  it("offers « Retirer » on a removable placement and « Annuler » once marked, each naming the space", () => {
    const marks: [string, boolean][] = [];
    const found = controls({ onMarkRemoval: (id, marked) => marks.push([id, marked]) });
    expect([...found.keys()].filter((id) => id.startsWith("audience-remove-"))).toEqual([
      "audience-remove-spc_running",
      "audience-remove-spc_off",
      "audience-remove-spc_marked",
    ]);
    (found.get("audience-remove-spc_off")?.onClick as () => void)();
    (found.get("audience-remove-spc_marked")?.onClick as () => void)();
    expect(marks).toEqual([
      ["spc_off", true],
      ["spc_marked", false],
    ]);
    expect(found.get("audience-remove-spc_marked")?.["aria-label"]).toBe(
      settingsFr["audience.space.undoRemoval"].replace("{{space}}", "spc_marked"),
    );
  });

  it("says what every team space means for the package, in its gender, with the spaces that switched it off", () => {
    const plan = { ...props().plan, chosen: EVERYONE, switchedOff: 2 };
    const agent = html({ plan });
    expect(agent).toContain(settingsFr["audience.teams.allSummary"]);
    expect(agent).toContain(
      settingsFr["audience.teams.switchedOff_other"].replace("{{count}}", "2"),
    );
    expect(html({ plan, type: "integration" })).toContain(
      settingsFr["audience.teams.allSummary_integration"],
    );
  });

  it("offers one personal checkbox with the package's help, none of it once the offer is not shown, frozen when not editable", () => {
    const out = html();
    expect(out).toContain('data-testid="audience-personal"');
    expect(out).toContain(settingsFr["audience.personal.all.help"]);
    expect(out).toContain(settingsFr["reach.personal.label"]);
    expect(controls().get("audience-personal")?.checked).toBe(true);
    expect(html({ plan: { ...props().plan, offerShown: false } })).not.toContain(
      "audience-personal",
    );
    // A reader who may not offer still sees where the modes stand, the offer locked.
    const chosen = controls({ offerEditable: false });
    expect(chosen.get("audience-space-axis")?.value).toBe("chosen");
    expect(chosen.get("audience-space-all")?.disabled).toBe(true);
    const offered = controls({ offerEditable: false, plan: { ...props().plan, chosen: EVERYONE } });
    expect(offered.get("audience-space-axis")?.value).toBe("all");
    for (const mode of ["own", "chosen"])
      expect(offered.get(`audience-space-${mode}`)?.disabled).toBe(true);
    expect(controls({ offerEditable: false }).get("audience-personal")?.disabled).toBe(true);
    expect(controls().get("audience-personal")?.disabled).toBeFalsy();
  });

  it("keeps, under every team space, the spaces a reader may switch on or off, for whoever moves the axis or not", () => {
    const switches = [
      space("spc_running", { after: "viaOffer", verb: "deactivate" }),
      space("spc_off", { after: "off", verb: "activate" }),
      space("spc_locked", { after: "viaOffer", verb: null, refusal: "deactivate" }),
    ];
    const plan = { ...props().plan, rows: switches, chosen: EVERYONE };
    for (const offerEditable of [false, true]) {
      const found = controls({ offerEditable, plan });
      expect(found.get("audience-space-spc_running")).toMatchObject({ checked: true });
      expect(found.get("audience-space-spc_off")).toMatchObject({ checked: false });
      expect(found.get("audience-space-spc_off")?.disabled).toBeFalsy();
      expect(found.get("audience-space-spc_locked")?.disabled).toBe(true);
    }
    // Nothing to switch anywhere: the list stays, ticked where the axis runs it, locked.
    const locked = { ...plan, rows: [switches[2]!] };
    expect(
      controls({ offerEditable: false, plan: locked }).get("audience-space-spc_locked"),
    ).toMatchObject({ checked: true, disabled: true });
  });

  it("reports the personal checkbox as a boolean, and holds it, with the reason, when the activation needs the offer", () => {
    const changes: boolean[] = [];
    const found = controls({ onPersonalChange: (all) => changes.push(all) });
    (found.get("audience-personal")?.onCheckedChange as (on: boolean) => void)(false);
    expect(changes).toEqual([false]);
    const plan = { ...props().plan, offerOnly: true };
    expect(controls({ plan }).get("audience-personal")?.disabled).toBe(true);
    expect(html({ plan })).toContain(settingsFr["audience.personal.activationNeedsOffer"]);
  });
});

describe("AudienceReach owner row", () => {
  const OWNER = settingsFr["reach.owner"];
  const MEMBERS = 'href="/workspace-settings/members"';
  const listed = (o: Partial<HomeListed> = {}): HomeListed => ({
    ...{ id: "spc_home", name: "Maison", personal: false, icon: null, color: null },
    ...{ isDefault: false, access: "member" as const, ...o },
  });
  const homeRow = space("spc_home", { after: "active", verb: "deactivate", home: true });
  const plan = { ...props().plan, rows: [homeRow, ...ROWS] };
  const withHome = (o: Partial<Props> = {}) =>
    props({ plan, home: listed(), onManageMembers: () => {}, ...o });

  it("marks the home row as the owner, with who edits the package and the members link, once", () => {
    const out = render(<AudienceReach {...withHome()} />);
    expect(count(out, OWNER)).toBe(1);
    expect(out).toContain(settingsFr["packages.homeTeam"]);
    expect(out).toContain(settingsFr["packages.homeManageMembers"]);
    expect(count(out, MEMBERS)).toBe(1);
    expect(out.indexOf(OWNER)).toBeLessThan(out.indexOf(settingsFr["packages.homeTeam"]));
    expect(out).not.toContain("audience-owner");
    const org = render(<AudienceReach {...withHome({ home: listed({ isDefault: true }) })} />);
    expect(org).toContain(settingsFr["packages.homeOrg"]);
    const integration = render(<AudienceReach {...withHome({ type: "integration" })} />);
    expect(integration).toContain(settingsFr["packages.homeTeam_integration"]);
  });

  it("links the members only for a reader who may enter the home, and says nothing of a home the listing lacks", () => {
    expect(render(<AudienceReach {...withHome({ onManageMembers: undefined })} />)).not.toContain(
      MEMBERS,
    );
    const unlisted = render(<AudienceReach {...withHome({ home: undefined })} />);
    expect(unlisted).toContain(OWNER);
    expect(unlisted).not.toContain(settingsFr["packages.homeTeam"]);
    expect(unlisted).not.toContain(MEMBERS);
  });

  it("keeps the home's activation switch, and its note after who edits", () => {
    const toggles: [string, boolean][] = [];
    let items = new Map<string, TestIdProps>();
    function Probe() {
      items = elementsByTestId(
        AudienceReach(withHome({ onToggle: (id, active) => toggles.push([id, active]) })),
      );
      return null;
    }
    render(<Probe />);
    expect(items.get("audience-space-spc_home")).toMatchObject({ checked: true });
    expect(items.get("audience-space-spc_home")?.disabled).toBeFalsy();
    (items.get("audience-space-spc_home")?.onCheckedChange as (on: boolean) => void)(false);
    expect(toggles).toEqual([["spc_home", false]]);
    const out = render(<AudienceReach {...withHome()} />);
    expect(out.indexOf(settingsFr["packages.homeTeam"])).toBeLessThan(out.indexOf(">hint<"));
  });

  it("keeps the home row first, with who edits and the members link, under every team space when nothing switches", () => {
    const locked = space("spc_home", { after: "viaOffer", verb: null, home: true });
    const rows = [locked, space("spc_other", { after: "viaOffer", verb: null })];
    const out = render(
      <AudienceReach {...withHome({ plan: { ...plan, rows, chosen: EVERYONE } })} />,
    );
    expect(out).toContain('data-testid="audience-space-spc_home"');
    expect(out).toContain(OWNER);
    expect(out).toContain(settingsFr["packages.homeTeam"]);
    expect(count(out, MEMBERS)).toBe(1);
    expect(out.indexOf("audience-space-spc_home")).toBeLessThan(
      out.indexOf("audience-space-spc_other"),
    );
  });

  it("draws a personal home under the personal axis, ticked where it runs, locked, its sentence for the reader's own only", () => {
    const me = listed({ id: "spc_me", personal: true });
    const personal = (o: Partial<Props>) =>
      props({ plan: { ...props().plan, homeRuns: true }, home: me, ...o });
    let items = new Map<string, TestIdProps>();
    function Probe() {
      items = elementsByTestId(AudienceReach(personal({})));
      return null;
    }
    render(<Probe />);
    expect(items.get("audience-personal-spc_me")).toMatchObject({ checked: true, disabled: true });
    const own = render(<AudienceReach {...personal({ onManageMembers: () => {} })} />);
    expect(own).toContain(OWNER);
    expect(own).toContain(settingsFr["packages.homePersonal"]);
    expect(own).not.toContain(MEMBERS);
    const foreign = render(<AudienceReach {...personal({ home: { ...me, access: "none" } })} />);
    expect(foreign).toContain(OWNER);
    expect(foreign).not.toContain(settingsFr["packages.homePersonal"]);
  });
});

describe("AudienceReach modes", () => {
  const HOME = space("spc_home", { home: true, after: "active", verb: null });
  const homeOnly = { ...props().plan, rows: [HOME, space("spc_live")] };

  it("names its home first: « {home} uniquement », else « Son espace seulement »", () => {
    expect(html({ home: undefined })).toContain(settingsFr["reach.summary.homeOnly"]);
    const named = html({
      home: {
        ...{ id: "spc_home", name: "Studio", personal: false, icon: null, color: null },
        ...{ isDefault: false, access: "member" as const },
      },
    });
    expect(named).toContain("Studio uniquement");
  });

  it("stands on its home alone when no space beyond it runs the package, on the chosen ones otherwise", () => {
    expect(controls({ plan: homeOnly }).get("audience-space-axis")?.value).toBe("own");
    expect(controls().get("audience-space-axis")?.value).toBe("chosen");
    expect(
      controls({ plan: { ...props().plan, chosen: EVERYONE } }).get("audience-space-axis")?.value,
    ).toBe("all");
  });

  it("says why it cannot come back to its home alone when a space stays on whatever the reader does", () => {
    const stuck = { ...homeOnly, rows: [HOME, space("spc_kept", { after: "active", verb: null })] };
    expect(controls({ plan: stuck }).get("audience-space-own")?.disabled).toBe(true);
    expect(html({ plan: stuck })).toContain(settingsFr["reach.mode.ownBlocked"]);
    expect(controls({ plan: homeOnly }).get("audience-space-own")?.disabled).toBeFalsy();
  });

  it("has no modes for a package the deployment activates everywhere", () => {
    const tree = controls({ plan: { ...props().plan, offerShown: false } });
    expect(tree.has("audience-space-axis")).toBe(false);
    expect(tree.has("audience-space-spc_live")).toBe(true);
  });
});
