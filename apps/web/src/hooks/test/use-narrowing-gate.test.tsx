// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { useNarrowingGate } from "../use-narrowing-gate.tsx";
import type { ReachAccess } from "../../lib/reach-axes.ts";

await i18nReady;

const STORED: ReachAccess = { all_personal_spaces: true, all_team_spaces: false, space_ids: ["a"] };
const TEAMS = [
  { id: "a", name: "Studio" },
  { id: "b", name: "Coffre" },
];

/** The gate's `request`, and what it saved straight away. */
function gate() {
  const saved: ReachAccess[] = [];
  let request!: (next: ReachAccess) => void;
  function Probe() {
    ({ request } = useNarrowingGate(STORED, TEAMS, (next: ReachAccess) => saved.push(next), {
      consequence: "…",
    }));
    return null;
  }
  render(<Probe />);
  return { request, saved };
}

describe("useNarrowingGate", () => {
  it("saves a change that takes nothing away at once", () => {
    const { request, saved } = gate();
    const wider = { ...STORED, space_ids: ["a", "b"] };
    request(wider);
    expect(saved).toEqual([wider]);
  });

  it("asks first when a team space or the personal spaces lose the subject", () => {
    for (const next of [
      { ...STORED, space_ids: [] },
      { ...STORED, all_personal_spaces: false },
    ]) {
      const { request, saved } = gate();
      request(next);
      expect(saved).toEqual([]);
    }
  });
});
