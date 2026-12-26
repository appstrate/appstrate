// SPDX-License-Identifier: Apache-2.0

/**
 * The compact run status: its container decides between the icon and the badge,
 * not the screen — a narrow table on a wide screen collapses too.
 */

import { describe, it, expect } from "bun:test";
import { terminalRunStatusValues } from "@appstrate/core/run-status";
import { RunStatusIcon } from "@appstrate/ui/components/run-status";
import { RunStatusBadge } from "../status-badge.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

describe("RunStatusBadge", () => {
  it("draws a run that waits for an answer apart from a success and from a failure", () => {
    const html = render(<RunStatusBadge status="input_required" />);
    expect(html).toContain("en attente de réponse");
    expect(html).toContain("text-warning");
    expect(html).not.toMatch(/text-(success|destructive)/);
  });

  it("gives every status a glyph of its own, and one to a status it does not know", () => {
    const glyph = (status: string) => {
      const [svg] = render(<RunStatusIcon status={status} />).match(/<svg.*<\/svg>/s) ?? [];
      return svg;
    };
    const ended = [...terminalRunStatusValues, "later"].map(glyph);
    expect(ended).not.toContain(undefined);
    expect(new Set(ended).size).toBe(ended.length);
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
