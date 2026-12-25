// SPDX-License-Identifier: Apache-2.0

/** The pill of a run's sub-runs, and the sentence a screen reader hears in its place. */

import { describe, expect, it } from "bun:test";
import type { SubRunsSummary } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { render } from "../../test/render.tsx";
import { makeSubRuns } from "../../test/run-fixture.ts";
import { SubRunsPill } from "../sub-runs-pill.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

function pill(over: Partial<SubRunsSummary>) {
  const html = render(<SubRunsPill subRuns={makeSubRuns({ total: 5, ...over })} />);
  const [drawn, spoken] = html.split('<span class="sr-only">');
  const text = (part = "") => part.replace(/<[^>]*>/g, "");
  return { drawn: text(drawn), spoken: text(spoken) };
}

describe("SubRunsPill", () => {
  it("counts the sub-runs, then what failed and what still goes", () => {
    expect(pill({}).drawn).toBe("5");
    expect(pill({ failed: 1 }).drawn).toBe("5 · 1 échec");
    expect(pill({ total: 3, active: 2 }).drawn).toBe("3 · 2 en cours");
    expect(pill({ failed: 2, active: 1 }).drawn).toBe("5 · 2 échecs · 1 en cours");
  });

  it("says a whole sentence to a screen reader", () => {
    expect(pill({ failed: 1, active: 2 }).spoken).toBe("5 sous-runs, 1 échec, 2 en cours");
    expect(pill({ total: 1 }).spoken).toBe("1 sous-run");
  });

  it("keeps the figures alone in a narrow container beside a name", () => {
    const html = render(
      <SubRunsPill subRuns={makeSubRuns({ total: 5, failed: 1 })} beside="short" />,
    );
    expect(html).toContain('<span class="@xs:hidden"> · 1</span>');
    expect(html).toContain('<span class="hidden @xs:inline"> · 1 échec</span>');
    expect(html).toContain('<span class="sr-only">5 sous-runs, 1 échec</span>');
  });

  it("leaves its counts out there beside a messages pill, never from its sentence", () => {
    const subRuns = makeSubRuns({ total: 5, failed: 1 });
    const html = render(<SubRunsPill subRuns={subRuns} beside="second" />);
    expect(html).toContain('<span class="hidden @xs:inline @lg:hidden"> · 1</span>');
    expect(html).toContain('<span class="hidden @lg:inline"> · 1 échec</span>');
    expect(html).toContain('<span class="sr-only">5 sous-runs, 1 échec</span>');
  });

  it("draws nothing for a run with none below it", () => {
    expect(render(<SubRunsPill subRuns={null} />)).toBe("");
  });
});
