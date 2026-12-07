// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { elementsByTestId, type TestIdProps } from "../../../test/testid-walker.tsx";
import type { AudienceSpaceRow } from "../../../lib/audience-spaces.ts";
import { AudienceSpaceList } from "../audience-space-list.tsx";
import settingsFr from "../../../locales/fr/settings.json";
import commonFr from "../../../locales/fr/common.json";

await i18nReady;
await i18n.changeLanguage("fr");

/** `here` and `checked` follow the plan's own rule; a row overrides them only to state a case. */
const space = (id: string, o: Partial<AudienceSpaceRow> = {}): AudienceSpaceRow => {
  const after = o.after ?? "absent";
  return {
    ...{ id, name: id, member: true, after, verb: "activate", refusal: null },
    ...{ write: null, removable: false, here: id === "spc_live" },
    checked: after === "active" || after === "viaOffer" || after === "awaitingMembers",
    ...o,
  };
};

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

type Props = Parameters<typeof AudienceSpaceList>[0];

function props(o: Partial<Props> = {}): Props {
  return {
    plan: { rows: ROWS, allTeams: false, switchedOff: 0 },
    type: "agent",
    hint: () => "hint",
    onToggle: () => {},
    onMarkRemoval: () => {},
    onAllChange: () => {},
    ...o,
  };
}

/** The list's controls by test id, with their props. */
function controls(o: Partial<Props> = {}): Map<string, TestIdProps> {
  let items = new Map<string, TestIdProps>();
  function Probe() {
    items = elementsByTestId(AudienceSpaceList(props(o)));
    return null;
  }
  render(<Probe />);
  return items;
}

const count = (html: string, text: string) => html.split(text).length - 1;
const html = (o: Partial<Props> = {}) => render(<AudienceSpaceList {...props(o)} />);

describe("AudienceSpaceList", () => {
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

  it("notes what a tick cannot say, once each: waiting, removed on save, a refusal alone, the hint of a running or offered row only", () => {
    const all = html();
    expect(count(all, settingsFr["audience.space.awaitingMembers"])).toBe(1);
    expect(count(all, settingsFr["audience.space.removedOnSave"])).toBe(1);
    expect(count(all, commonFr["library.notOffered"])).toBe(1);
    expect(count(all, `>${commonFr["library.runtimeBound"]}<`)).toBe(1);
    expect(count(all, ">hint<")).toBe(2);
    expect(html({ type: "integration" })).toContain(
      settingsFr["audience.space.removedOnSave_integration"],
    );
    expect(count(all, `>${settingsFr["catalogue.here"]}<`)).toBe(1);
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
    expect(found.get("audience-remove-spc_off")?.["aria-label"]).toBe(
      settingsFr["catalogue.revokeFrom"].replace("{{space}}", "spc_off"),
    );
    expect(found.get("audience-remove-spc_marked")?.["aria-label"]).toBe(
      settingsFr["audience.space.undoRemoval"].replace("{{space}}", "spc_marked"),
    );
    const all = html();
    expect(count(all, `>${commonFr["btn.remove"]}<`)).toBe(2);
    expect(count(all, `>${commonFr["btn.cancel"]}<`)).toBe(1);
  });

  it("gives way to the summary while the offer reaches every team space, in the package's gender", () => {
    const plan = { rows: ROWS, allTeams: true, switchedOff: 2 };
    const agent = html({ plan });
    expect(agent).toContain(settingsFr["audience.teams.allSummary"]);
    expect(agent).toContain(
      settingsFr["audience.teams.switchedOff_other"].replace("{{count}}", "2"),
    );
    expect(agent).not.toContain("audience-space-spc_live");
    expect(html({ plan, type: "integration" })).toContain(
      settingsFr["audience.teams.allSummary_integration"],
    );
  });
});
