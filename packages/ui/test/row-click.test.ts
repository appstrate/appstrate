// SPDX-License-Identifier: Apache-2.0

/** Which click on a table row opens the row, and which one a control inside it keeps. */

import { describe, expect, it } from "bun:test";
import { handOver } from "../src/row-click.ts";

// No DOM here: a row and what a click lands on are stubs that answer `contains` and `closest`.
describe("a row's click", () => {
  const row = { inside: new Set<object>() };
  const node = (control: object | null) => {
    const element = { closest: () => control };
    row.inside.add(element);
    return element;
  };
  const click = (
    target: object,
    modifiers: Partial<Record<"metaKey" | "ctrlKey", boolean>> = {},
  ) => {
    let opened = false;
    handOver(
      {
        target: target as unknown as EventTarget,
        currentTarget: { contains: (other) => row.inside.has(other as object) },
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        ...modifiers,
      },
      () => {
        opened = true;
      },
    );
    return opened;
  };

  it("opens the row from a cell, even inside a focusable ancestor such as a tab panel", () => {
    const tabPanel = {};
    expect(click(node(null))).toBe(true);
    expect(click(node(tabPanel))).toBe(true);
  });

  it("leaves a control of the row its own click, and a modified click to the browser", () => {
    const menu = {};
    row.inside.add(menu);
    expect(click(node(menu))).toBe(false);
    expect(click(node(null), { metaKey: true })).toBe(false);
  });
});
