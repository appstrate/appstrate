// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  orderStepSpaces,
  preselectedStepSpace,
  settleStepPick,
  type StepSpace,
} from "../space-step";

const space = (id: string, over: Partial<StepSpace> = {}): StepSpace => ({
  id,
  personal: false,
  access: "member",
  ...over,
});
const mine = space("me", { personal: true });
const labels: Record<string, string> = { me: "Mon espace", a: "Zeta", b: "alpha", c: "Beta" };
const label = (s: StepSpace) => labels[s.id] ?? s.id;

describe("orderStepSpaces", () => {
  it("puts the personal space first, then the others alphabetically", () => {
    const out = orderStepSpaces([space("a"), space("b"), mine, space("c")], label);
    expect(out.map((s) => s.id)).toEqual(["me", "b", "c", "a"]);
  });

  it("does not put somebody else's personal space first", () => {
    const other = space("a", { personal: true, access: "none" });
    expect(orderStepSpaces([other, space("b")], label).map((s) => s.id)).toEqual(["b", "a"]);
  });

  it("does not mutate its input", () => {
    const input = [space("a"), mine];
    orderStepSpaces(input, label);
    expect(input[0]!.id).toBe("a");
  });
});

describe("preselectedStepSpace", () => {
  const all = [space("a"), mine];
  it("personal (default): the personal space, else none", () => {
    expect(preselectedStepSpace(all)).toBe("me");
    expect(preselectedStepSpace([space("a")])).toBeNull();
  });
  it("owner: the owner when offered, else personal, else none", () => {
    expect(preselectedStepSpace(all, "owner", "a")).toBe("a");
    expect(preselectedStepSpace(all, "owner", "gone")).toBe("me");
    expect(preselectedStepSpace(all, "owner", null)).toBe("me");
    expect(preselectedStepSpace([space("b")], "owner", "gone")).toBeNull();
  });
  it("none: never a space", () => {
    expect(preselectedStepSpace(all, "none", "a")).toBeNull();
  });
});

describe("settleStepPick", () => {
  it("a sync pick closes the step without a pending phase", async () => {
    let pending = 0;
    expect(
      await settleStepPick(
        () => {},
        "a",
        () => pending++,
      ),
    ).toBe(true);
    expect(pending).toBe(0);
  });
  it("an async pick is pending, then closes", async () => {
    let pending = 0;
    expect(
      await settleStepPick(
        async () => {},
        "a",
        () => pending++,
      ),
    ).toBe(true);
    expect(pending).toBe(1);
  });
  it("a rejected pick keeps the step open", async () => {
    expect(
      await settleStepPick(
        () => Promise.reject(new Error("x")),
        "a",
        () => {},
      ),
    ).toBe(false);
  });
});
