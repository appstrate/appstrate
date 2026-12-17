// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { render } from "../../test/render";
import {
  SpaceField,
  SpaceStepBody,
  SpaceStepFooter,
  type StepChoiceSpace,
} from "../space-step-dialog";

const space = (id: string, name: string, over: Partial<StepChoiceSpace> = {}): StepChoiceSpace => ({
  id,
  name,
  personal: false,
  access: "member",
  icon: null,
  color: null,
  ...over,
});
const mine = space("me", "Pierre", { personal: true });
const spaces = [space("z", "Zeta"), space("a", "Alpha"), mine];
const noop = () => {};

describe("SpaceStepBody", () => {
  it("lists the personal space first, then the others alphabetically", () => {
    const html = render(<SpaceStepBody spaces={spaces} value={null} onChange={noop} />);
    const at = (s: string) => html.indexOf(s);
    expect(at("Mon espace")).toBeGreaterThan(-1);
    expect(at("Mon espace")).toBeLessThan(at("Alpha"));
    expect(at("Alpha")).toBeLessThan(at("Zeta"));
  });

  it("is a labelled radio group, one radio per space, named by its label", () => {
    const html = render(<SpaceStepBody spaces={spaces} value="a" onChange={noop} />);
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('aria-label="Espace"');
    expect(html.match(/role="radio"/g)).toHaveLength(3);
    expect(html).toMatch(/<label[^>]*for="[^"]+"[^>]*>.*Alpha/);
    expect(html).toContain('aria-checked="true"');
  });

  it("renders hints", () => {
    const html = render(
      <SpaceStepBody
        spaces={spaces}
        value={null}
        onChange={noop}
        hints={{ a: "3 sur 5 à installer" }}
      />,
    );
    expect(html).toContain("3 sur 5 à installer");
  });

  it("shows the summary line only with a count and a reason", () => {
    const body = (excluded?: { count: number; reason: string }) =>
      render(<SpaceStepBody spaces={spaces} value={null} onChange={noop} excluded={excluded} />);
    expect(body({ count: 2, reason: "l'agent n'y est pas actif" })).toContain(
      "2 autres espaces : l'agent n'y est pas actif",
    );
    expect(body({ count: 1, reason: "pas actif" })).toContain("1 autre espace : pas actif");
    expect(body({ count: 0, reason: "pas actif" })).not.toContain("autre");
    expect(body({ count: 2, reason: "" })).not.toContain("autres espaces");
    expect(body()).not.toContain("autre");
  });
});

describe("SpaceStepFooter", () => {
  const footer = (selected: boolean, pending = false) =>
    render(
      <SpaceStepFooter
        confirm="Lancer"
        selected={selected}
        pending={pending}
        onConfirm={noop}
        onClose={noop}
      />,
    );

  it("labels confirm with the verb, enabled once a space is selected", () => {
    const html = footer(true);
    expect(html).toContain("Lancer");
    expect(html).toContain("Annuler");
    expect(html).not.toContain("Continuer");
    expect(html).not.toMatch(/ disabled[=> ]/);
  });

  it("disables confirm with no selection", () => {
    expect(footer(false)).toMatch(/<button[^>]*disabled[^>]*>Lancer/);
  });

  it("spins confirm while pending", () => {
    expect(footer(true, true)).toContain('aria-busy="true"');
  });
});

describe("SpaceField", () => {
  it("heads the list with an Espace legend", () => {
    const html = render(<SpaceField spaces={spaces} value={null} onChange={noop} />);
    expect(html).toContain("<legend");
    expect(html).toContain("Espace");
  });
});
