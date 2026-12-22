// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { ComponentProps } from "react";
import type { Link } from "react-router";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { findElement } from "../../../test/testid-walker.tsx";
import { DailyCallsChart } from "../daily-calls-chart.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const DAYS = [
  { date: "2026-12-08", calls: 40, failed: 1 },
  { date: "2026-12-09", calls: 26, failed: 11 },
  { date: "2026-12-10", calls: 0, failed: 0 },
];
const TOTALS = { calls: 66, failed: 12 };

const dayHref = (date: string) => `/calls?day=${date}`;
const readout = (html: string) => /daily-calls-readout">([^<]*)</.exec(html)?.[1];
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("DailyCallsChart", () => {
  it("says every day's figures in words, in the day it is, and costs one tab stop", () => {
    const html = render(<DailyCallsChart days={DAYS} totals={TOTALS} dayHref={dayHref} />);
    expect(html).toContain('aria-label="mardi 8 décembre : 40 appels, dont 1 en échec"');
    expect(html).toContain('aria-label="mercredi 9 décembre : 26 appels, dont 11 en échec"');
    expect(html).toContain('aria-label="jeudi 10 décembre : 0 appel"');
    expect(count(html, 'tabindex="0"')).toBe(1);
    expect(count(html, 'tabindex="-1"')).toBe(2);
  });

  it("reads the period's total until a day is hovered or focused", () => {
    expect(readout(render(<DailyCallsChart days={DAYS} totals={TOTALS} dayHref={dayHref} />))).toBe(
      "Sur la période : 66 appels, dont 12 en échec",
    );
  });

  it("reads a day at the first tap of a finger, and opens it at the second", () => {
    /** Whether each tap on 9 December opened its calls, and the line above the plot after them. */
    const taps = (pointers: string[]) => {
      const opened: boolean[] = [];
      function Probe() {
        const tree = DailyCallsChart({ days: DAYS, totals: TOTALS, dayHref });
        const pointerType = pointers[opened.length];
        if (pointerType) {
          const link = findElement<ComponentProps<typeof Link>>(
            tree,
            (el) => el.props.to === dayHref("2026-12-09"),
          )!.props;
          let opens = true;
          link.onPointerDown!({ pointerType } as never);
          link.onClick!({
            preventDefault: () => (opens = false),
            currentTarget: { focus: () => link.onFocus!({} as never) },
          } as never);
          opened.push(opens);
        }
        return tree;
      }
      return { line: readout(render(<Probe />)), opened };
    };
    expect(taps(["touch"])).toEqual({
      line: "mercredi 9 décembre : 26 appels, dont 11 en échec",
      opened: [false],
    });
    expect(taps(["touch", "touch"]).opened).toEqual([false, true]);
    expect(taps(["mouse"]).opened).toEqual([true]);
  });

  it("draws each day's share of the axis, and no bar without a call", () => {
    const html = render(<DailyCallsChart days={DAYS} totals={TOTALS} dayHref={dayHref} />);
    // 40 calls: the axis goes to 40.
    expect(html).toContain(">40</span><span>20</span><span>0</span>");
    const heights = [...html.matchAll(/style="height:([\d.]+)%"/g)].map(([, share]) =>
      Math.round(Number(share)),
    );
    expect(heights).toEqual([3, 98, 28, 38]);
    // One failure among forty calls stays visible.
    expect(html).toMatch(/min-h-\[3px\] [^"]*bg-destructive" style="height:2\.5%"/);
  });

  it("leads each day to its calls", () => {
    const html = render(<DailyCallsChart days={DAYS} totals={TOTALS} dayHref={dayHref} />);
    expect(count(html, "<a ")).toBe(3);
    expect(html).toContain('href="/calls?day=2026-12-09"');
  });

  it("reads the chosen day, marks it and stops the Tab key on it", () => {
    const html = render(
      <DailyCallsChart
        compact
        days={DAYS}
        totals={TOTALS}
        dayHref={dayHref}
        chosenDay="2026-12-09"
      />,
    );
    expect(readout(html)).toBe("mercredi 9 décembre : 26 appels, dont 11 en échec");
    expect(html).toMatch(/<a [^>]*9 décembre[^>]*aria-current="true"/);
    expect(count(html, "aria-current")).toBe(1);
    expect(html).toMatch(/tabindex="0"[^>]*9 décembre/);
  });

  it("speaks and draws failures alone when only they are counted", () => {
    const html = render(
      <DailyCallsChart
        compact
        failedOnly
        days={DAYS.map((day) => ({ ...day, calls: day.failed }))}
        totals={{ calls: TOTALS.failed, failed: TOTALS.failed }}
        dayHref={dayHref}
      />,
    );
    expect(readout(html)).toBe("Sur la période : 12 échecs");
    expect(html).toContain('aria-label="mardi 8 décembre : 1 échec"');
    expect(html).not.toContain("Sans échec");
  });
});
