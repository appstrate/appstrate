// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ReactElement } from "react";
import { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { shownRefusal, useNarrowingGate } from "../use-narrowing-gate.tsx";
import type { ReachAccess } from "../../lib/reach-axes.ts";
import type { ReachNarrowingConfirm } from "../../components/reach-narrowing-confirm.tsx";

await i18nReady;

const STORED: ReachAccess = { all_personal_spaces: true, all_team_spaces: false, space_ids: ["a"] };
const TEAMS = [
  { id: "a", name: "Studio" },
  { id: "b", name: "Coffre" },
];

type Confirm = ReactElement<Parameters<typeof ReachNarrowingConfirm>[0]>;

/** Requests `next` once, during the render; what it saved straight away and the confirmation shown. */
function requested(next: ReachAccess, noteOf?: (next: ReachAccess) => string | null) {
  const saved: ReachAccess[] = [];
  let confirm: Confirm | null = null;
  let fired = false;
  function Probe() {
    const gate = useNarrowingGate(STORED, TEAMS, (value: ReachAccess) => void saved.push(value), {
      consequence: "…",
      noteOf,
      draft: STORED,
    });
    // A render-phase update: the component renders again with the gate's state set.
    if (!fired) {
      fired = true;
      gate.request(next);
    }
    confirm = (gate.confirm || null) as Confirm | null;
    return null;
  }
  render(<Probe />);
  const shown = confirm as Confirm | null;
  return {
    saved,
    names: shown?.props.narrowing.teamSpaceIds.map(shown.props.spaceName) ?? null,
    personal: shown?.props.narrowing.personal ?? null,
  };
}

describe("useNarrowingGate", () => {
  it("saves a change that takes nothing away at once", () => {
    const wider = { ...STORED, space_ids: ["a", "b"] };
    expect(requested(wider)).toEqual({ saved: [wider], names: null, personal: null });
  });

  it("asks first when only a side effect is named, though no space loses the subject", () => {
    const same = { ...STORED, space_ids: ["a", "b"] };
    expect(requested(same, () => "default drops")).toEqual({
      saved: [],
      names: [],
      personal: false,
    });
  });

  it("shows a refusal only while the draft it answered is still the one on screen", () => {
    const draft = {};
    const refused = { draft, message: "épinglée" };
    expect(shownRefusal(refused, draft)).toBe("épinglée");
    expect(shownRefusal(refused, {})).toBeNull();
    expect(shownRefusal(null, draft)).toBeNull();
  });

  it("asks first, naming the team spaces that lose the subject", () => {
    expect(requested({ ...STORED, space_ids: [] })).toEqual({
      saved: [],
      names: ["Studio"],
      personal: false,
    });
  });

  it("asks first when the personal spaces lose the subject", () => {
    expect(requested({ ...STORED, all_personal_spaces: false })).toEqual({
      saved: [],
      names: [],
      personal: true,
    });
  });
});
