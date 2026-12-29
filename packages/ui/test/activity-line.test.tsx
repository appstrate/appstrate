// SPDX-License-Identifier: Apache-2.0

/**
 * What a line names, cut on the side that tells least, and the entry of a line under a rail. A static render never runs effects, so every row it draws is
 * one that was there when its rail appeared: none of them animates, outside a rail neither.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityId, ActivityLine, ActivityRail } from "../src/transcript/activity-line.tsx";

describe("ActivityLine entry", () => {
  it("does not animate the rows a rail appears with", () => {
    const html = renderToStaticMarkup(
      <ActivityRail>
        <ActivityLine lead={null}>one</ActivityLine>
        <ActivityLine lead={null} className="extra">
          two
        </ActivityLine>
      </ActivityRail>,
    );
    expect(html).toContain("one");
    expect(html).toContain("extra");
    expect(html).not.toContain("starting:");
  });

  it("never animates a line outside a rail", () => {
    const html = renderToStaticMarkup(<ActivityLine lead={null}>header</ActivityLine>);
    expect(html).not.toContain("starting:");
  });
});

describe("ActivityId", () => {
  const cutAtStart = (id: string) =>
    renderToStaticMarkup(<ActivityId>{id}</ActivityId>).includes("direction:rtl");

  it("keeps the end of a path, and the start of anything else", () => {
    const paths = ["skill://acme/notes/references/naming.md", "/v1/files/42", "@acme/reporter"];
    expect(paths.map(cutAtStart)).toEqual([true, true, true]);
    const others = ["getAgent", "ls -la /tmp", "3 / 4"];
    expect(others.map(cutAtStart)).toEqual([false, false, false]);
  });
});
