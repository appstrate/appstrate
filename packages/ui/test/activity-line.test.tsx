// SPDX-License-Identifier: Apache-2.0

/**
 * The entry of a line under a rail. A static render never runs effects, so every row it draws is
 * one that was there when its rail appeared: none of them animates, outside a rail neither.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityLine, ActivityRail } from "../src/transcript/activity-line.tsx";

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
