// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { elementsByTestId, textsOf, type TestIdProps } from "../../../test/testid-walker.tsx";
import type { AudienceSpaceRow } from "../../../lib/audience-spaces.ts";
import { AudienceReach, type HomeListed } from "../audience-reach.tsx";
import settingsFr from "../../../locales/fr/settings.json";
import commonFr from "../../../locales/fr/common.json";

await i18nReady;
await i18n.changeLanguage("fr");

/** `here` and `checked` follow the plan's own rule (a tick is the access); a row overrides them only to state a case. */
const space = (id: string, o: Partial<AudienceSpaceRow> = {}): AudienceSpaceRow => {
  const after = o.after ?? "absent";
  return {
    ...{ id, name: id, member: true, after, verb: "activate", refusal: null },
    ...{ write: null, joins: false, removable: false, here: id === "spc_live", home: false },
    ...{ active: false, switchVerb: null, switchRefusal: null, flip: null, previous: false },
    checked: after !== "absent",
    ...o,
  };
};

const EVERYONE = { all_team_spaces: true };

const ROWS = [
  space("spc_live"),
  space("spc_locked", { verb: null, refusal: "notPlaced" }),
  space("spc_shared", { after: "awaitingMembers", verb: "share", write: "share" }),
  space("spc_running", { after: "active", verb: "remove", removable: true }),
  space("spc_off", { after: "off", verb: "remove", removable: true }),
  space("spc_marked", { after: "absent", verb: "remove", write: "remove", removable: true }),
  space("spc_via", { after: "viaOffer", verb: null }),
  space("spc_runtime", { verb: null, refusal: "runtimeBound" }),
];

type Props = Parameters<typeof AudienceReach>[0];

function props(o: Partial<Props> = {}): Props {
  return {
    plan: {
      rows: ROWS,
      chosen: { all_team_spaces: false },
      offerShown: true,
      ownShown: true,
      byAccess: true,
      personal: null,
    },
    type: "agent",
    offerEditable: true,
    hint: () => "hint",
    onModeChange: () => {},
    onToggle: () => {},
    onSwitch: () => {},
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
  it("ticks a row the package is in, on, off or waiting, locks one without a verb, and reports a tick with its space", () => {
    const toggles: [string, boolean][] = [];
    const found = controls({ onToggle: (id, active) => toggles.push([id, active]) });
    const rowState = (key: "checked" | "disabled") =>
      ROWS.filter((row) => found.get(`audience-space-${row.id}`)?.[key]).map((row) => row.id);
    expect(rowState("checked")).toEqual(["spc_shared", "spc_running", "spc_off", "spc_via"]);
    expect(rowState("disabled")).toEqual(["spc_locked", "spc_via", "spc_runtime"]);
    (found.get("audience-space-spc_live")?.onCheckedChange as (on: boolean) => void)(true);
    expect(toggles).toEqual([["spc_live", true]]);
  });

  it("notes what a tick cannot say, once each, and marks the working space once", () => {
    const all = html();
    expect(count(all, settingsFr["audience.space.awaitingMembers"])).toBe(1);
    expect(count(all, settingsFr["audience.space.removedOnSave"])).toBe(1);
    expect(count(all, commonFr["library.cannotShareHere"])).toBe(1);
    expect(count(all, `>${commonFr["library.runtimeBound"]}<`)).toBe(1);
    expect(count(all, ">hint<")).toBe(2);
    expect(html({ type: "integration" })).toContain(
      settingsFr["audience.space.removedOnSave_integration"],
    );
    expect(count(all, `>${settingsFr["reach.here"]}<`)).toBe(1);
  });

  it("ends each row on its switch, locked where the plan gives no verb, and reports a flip with its space", () => {
    const flips: [string, boolean][] = [];
    const rows = [
      space("spc_on", { after: "active", checked: true, active: true, switchVerb: "deactivate" }),
      space("spc_none", { switchVerb: null }),
    ];
    const found = controls({
      plan: { ...props().plan, rows },
      onSwitch: (id, active) => flips.push([id, active]),
    });
    expect(found.get("audience-switch-spc_on")).toMatchObject({ checked: true });
    expect(found.get("audience-switch-spc_on")?.disabled).toBeFalsy();
    expect(found.get("audience-switch-spc_none")).toMatchObject({ checked: false, disabled: true });
    (found.get("audience-switch-spc_on")?.onCheckedChange as (on: boolean) => void)(false);
    expect(flips).toEqual([["spc_on", false]]);
    expect(html()).toContain(settingsFr["audience.columns.access"]);
  });

  it("says why a ticked space's switch is locked", () => {
    const rows = [space("spc_on", { after: "active", switchRefusal: "deactivate" })];
    expect(html({ plan: { ...props().plan, rows } })).toContain(
      commonFr["library.cannotDeactivate"],
    );
  });

  it("has no switch nor columns where a tick is the switch (no access chosen)", () => {
    const plan = { ...props().plan, byAccess: false };
    expect([...controls({ plan }).keys()].some((key) => key.startsWith("audience-switch-"))).toBe(
      false,
    );
    expect(html({ plan })).not.toContain(settingsFr["audience.columns.access"]);
  });

  it("leads with the reader's personal space and its switch alone, when the package is there", () => {
    const me = { id: "spc_me", name: "Moi", personal: true, icon: null, color: null };
    const personal = {
      id: "spc_me",
      home: false,
      active: false,
      switchVerb: "activate" as const,
      switchRefusal: null,
      flip: null,
    };
    const found = controls({ plan: { ...props().plan, personal }, personalSpace: me });
    expect(found.get("audience-space-spc_me")).toMatchObject({ checked: true, disabled: true });
    expect(found.get("audience-switch-spc_me")?.disabled).toBeFalsy();
    const out = html({ plan: { ...props().plan, personal }, personalSpace: me });
    expect(out.indexOf("audience-space-spc_me")).toBeLessThan(
      out.indexOf("audience-space-spc_live"),
    );
  });

  it("names the owner a move leaves, its tick free, and what unticking it does", () => {
    const left = (checked: boolean) =>
      space("spc_left", {
        ...(checked ? { after: "active", verb: "remove" } : { after: "off", verb: "share" }),
        checked,
        previous: true,
      });
    const kept = { plan: { ...props().plan, rows: [left(true)] } };
    expect(html(kept)).toContain(settingsFr["audience.space.previousOwner"]);
    expect(controls(kept).get("audience-space-spc_left")?.disabled).toBeFalsy();
    // Unticked beside another chosen space, the list stays and says what the save does there.
    const chosen = space("spc_live", { after: "active", checked: true, verb: "remove" });
    expect(html({ plan: { ...props().plan, rows: [chosen, left(false)] } })).toContain(
      settingsFr["audience.space.removedOnSave"],
    );
  });

  it("offers no « Retirer »: unticking a space removes it", () => {
    expect([...controls().keys()].filter((id) => id.startsWith("audience-remove-"))).toEqual([]);
  });

  it("says what every team space means for the package, in its gender", () => {
    const plan = { ...props().plan, chosen: EVERYONE };
    expect(html({ plan })).toContain(settingsFr["audience.teams.allSummary"]);
    expect(html({ plan, type: "integration" })).toContain(
      settingsFr["audience.teams.allSummary_integration"],
    );
  });

  it("shows the axis where it stands, frozen for a reader who may not offer, and none once the offer is not shown", () => {
    expect(controls().get("audience-space-axis")).toMatchObject({ value: "chosen" });
    expect(html({ plan: { ...props().plan, offerShown: false } })).not.toContain(
      "audience-space-axis",
    );
    // A reader who may not offer still sees where the modes stand, the offer locked.
    const chosen = controls({ offerEditable: false });
    expect(chosen.get("audience-space-axis")?.value).toBe("chosen");
    expect(chosen.get("audience-space-all")?.disabled).toBe(true);
    const offered = controls({ offerEditable: false, plan: { ...props().plan, chosen: EVERYONE } });
    expect(offered.get("audience-space-axis")?.value).toBe("all");
    for (const mode of ["own", "chosen"])
      expect(offered.get(`audience-space-${mode}`)?.disabled).toBe(true);
  });

  it("lists every team space under every team space, each with its switch", () => {
    const plan = { ...props().plan, chosen: EVERYONE };
    const keys = [...controls({ plan }).keys()];
    expect(keys.filter((key) => key.startsWith("audience-space-spc_")).length).toBe(ROWS.length);
    expect(keys.filter((key) => key.startsWith("audience-switch-spc_")).length).toBe(ROWS.length);
  });
});

describe("AudienceReach owner row", () => {
  const OWNER = settingsFr["reach.owner"];
  const MEMBERS = 'href="/workspace-settings/members"';
  const listed = (o: Partial<HomeListed> = {}): HomeListed => ({
    ...{ id: "spc_home", name: "Maison", personal: false, icon: null, color: null },
    ...{ isDefault: false, access: "member" as const, ...o },
  });
  const homeRow = space("spc_home", { after: "active", verb: null, home: true });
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

  it("ticks the home, locked, its note after who edits", () => {
    let items = new Map<string, TestIdProps>();
    function Probe() {
      items = elementsByTestId(AudienceReach(withHome()));
      return null;
    }
    render(<Probe />);
    expect(items.get("audience-space-spc_home")).toMatchObject({ checked: true, disabled: true });
    const out = render(<AudienceReach {...withHome()} />);
    expect(out.indexOf(settingsFr["packages.homeTeam"])).toBeLessThan(out.indexOf(">hint<"));
  });

  it("keeps the home row first under every team space", () => {
    const locked = space("spc_home", { after: "off", verb: null, home: true });
    const rows = [locked, space("spc_other", { after: "viaOffer", verb: null })];
    const out = render(
      <AudienceReach {...withHome({ plan: { ...plan, rows, chosen: EVERYONE } })} />,
    );
    expect(out.indexOf("audience-space-spc_home")).toBeLessThan(
      out.indexOf("audience-space-spc_other"),
    );
    expect(count(out, OWNER)).toBe(1);
  });

  it("draws a personal home as the first row of the team list, ticked, locked, its sentence for the reader's own only", () => {
    const me = listed({ id: "spc_me", personal: true });
    const personal = (o: Partial<Props>) => props({ home: me, ...o });
    let items = new Map<string, TestIdProps>();
    function Probe() {
      items = elementsByTestId(AudienceReach(personal({})));
      return null;
    }
    render(<Probe />);
    expect(items.get("audience-space-spc_me")).toMatchObject({ checked: true, disabled: true });
    const own = render(<AudienceReach {...personal({ onManageMembers: () => {} })} />);
    expect(own.indexOf("audience-space-spc_me")).toBeLessThan(
      own.indexOf("audience-space-spc_live"),
    );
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

  it("names its first mode « Propriétaire uniquement »", () => {
    expect(controls().get("audience-space-own")?.label).toBe(settingsFr["audience.ownerOnly"]);
  });

  it("stands on its home alone when no space beyond it runs the package, on the chosen ones otherwise", () => {
    expect(controls({ plan: homeOnly }).get("audience-space-axis")?.value).toBe("own");
    expect(controls().get("audience-space-axis")?.value).toBe("chosen");
    expect(
      controls({ plan: { ...props().plan, chosen: EVERYONE } }).get("audience-space-axis")?.value,
    ).toBe("all");
  });

  it("offers no home alone to a package that has none, and stands on the chosen spaces instead", () => {
    // A system package: no row is its home, nothing runs yet.
    const homeless = { ...props().plan, rows: [space("spc_live")], ownShown: false };
    const modes = controls({ plan: homeless });
    expect(modes.get("audience-space-own")).toBeUndefined();
    expect(modes.get("audience-space-axis")?.value).toBe("chosen");
    expect(html({ plan: homeless, home: undefined })).not.toContain(
      settingsFr["audience.ownerOnly"],
    );
  });

  it("says why it cannot come back to its home alone when a space stays on whatever the reader does", () => {
    const stuck = { ...homeOnly, rows: [HOME, space("spc_kept", { after: "active", verb: null })] };
    expect(controls({ plan: stuck }).get("audience-space-own")?.disabled).toBe(true);
    expect(textsOf(controls({ plan: stuck }).get("audience-space-own")?.children)).toContain(
      settingsFr["reach.mode.ownBlocked"],
    );
    expect(controls({ plan: homeOnly }).get("audience-space-own")?.disabled).toBeFalsy();
  });

  it("has no modes for a package the deployment activates everywhere", () => {
    const tree = controls({ plan: { ...props().plan, offerShown: false } });
    expect(tree.has("audience-space-axis")).toBe(false);
    expect(tree.has("audience-space-spc_live")).toBe(true);
  });
});
