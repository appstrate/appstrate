// SPDX-License-Identifier: Apache-2.0

/**
 * The compact run status: its container decides between the icon and the badge,
 * not the screen — a narrow table on a wide screen collapses too.
 */

import { describe, it, expect } from "bun:test";
import { runStatusValues } from "@appstrate/core/run-status";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { RunStatusBadge } from "../status-badge.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

describe("RunStatusIcon", () => {
  const shape = (status: string) =>
    render(<RunStatusIcon status={status} />).match(/<svg[^>]*>(.*)<\/svg>/s)?.[1];

  it("gives every status a shape of its own: the tone alone never tells two apart", () => {
    const shapes = runStatusValues.map(shape);
    expect(shapes).not.toContain(undefined);
    expect(new Set(shapes).size).toBe(runStatusValues.length);
  });

  it("turns only while the run is going", () => {
    const turning = runStatusValues.filter((status) =>
      render(<RunStatusIcon status={status} />).includes("animate-spin"),
    );
    expect(turning).toEqual(["running"]);
  });
});

describe("RunStatusBadge compact", () => {
  const html = render(<RunStatusBadge status="success" compact />);

  it("switches on its container's width, not the viewport's", () => {
    expect(html).toContain("@lg:hidden");
    expect(html).toContain("@lg:inline-flex");
    expect(html).not.toContain("sm:hidden");
    expect(html).not.toContain("sm:inline-flex");
  });

  it("names the status for a screen reader when only the icon shows", () => {
    expect(html).toMatch(/<span class="sr-only">succès<\/span>/);
  });
});
