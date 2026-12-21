// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { DailyCallsChart } from "../daily-calls-chart.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const DAYS = [
  { date: "2026-12-08", calls: 40, failed: 1 },
  { date: "2026-12-09", calls: 26, failed: 11 },
  { date: "2026-12-10", calls: 0, failed: 0 },
];

const readout = (html: string) => /daily-calls-readout">([^<]*)</.exec(html)?.[1];
const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("DailyCallsChart", () => {
  it("says every day's figures in words, in the day it is, and costs one tab stop", () => {
    const html = render(<DailyCallsChart days={DAYS} />);
    expect(html).toContain('aria-label="mardi 8 décembre : 40 appels, dont 1 en échec"');
    expect(html).toContain('aria-label="mercredi 9 décembre : 26 appels, dont 11 en échec"');
    expect(html).toContain('aria-label="jeudi 10 décembre : 0 appel"');
    expect(count(html, 'tabindex="0"')).toBe(1);
    expect(count(html, 'tabindex="-1"')).toBe(2);
  });

  it("opens on the day whose failures stand out, else on the period's total", () => {
    expect(readout(render(<DailyCallsChart days={DAYS} />))).toBe(
      "Le plus d’échecs : mercredi 9 décembre, 26 appels, dont 11 en échec",
    );
    expect(readout(render(<DailyCallsChart days={[DAYS[0]!, DAYS[2]!]} />))).toBe(
      "Sur la période : 40 appels, dont 1 en échec",
    );
  });

  it("stacks the failures over the rest, on the axis' scale and never under 3 px", () => {
    const html = render(<DailyCallsChart days={DAYS} />);
    // 40 calls: the axis goes to 40.
    expect(html).toContain(">40</span><span>20</span><span>0</span>");
    expect(html).toContain(
      'min-h-[3px] shrink-0 rounded-t-[3px] bg-destructive" style="height:2.5%"',
    );
    expect(html).toContain('min-h-px bg-primary" style="height:97.5%"');
    // A day without a call draws no bar.
    expect(count(html, 'style="height:')).toBe(4);
  });

  it("links a day only where it leads somewhere", () => {
    expect(render(<DailyCallsChart days={DAYS} />)).not.toContain("<a ");
    const linked = render(<DailyCallsChart days={DAYS} dayHref={(date) => `/calls?day=${date}`} />);
    expect(count(linked, "<a ")).toBe(3);
    expect(linked).toContain('href="/calls?day=2026-12-09"');
  });
});
