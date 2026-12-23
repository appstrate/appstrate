// SPDX-License-Identifier: Apache-2.0

/**
 * `TurnsTable` normalization tests, driven through its only public surface
 * `RunTurnsDetail` — the table is a private child, and exporting it just to
 * test it would widen the module boundary for the test's convenience.
 *
 * No DOM: the component is rendered with `renderToStaticMarkup` and asserted
 * on its HTML.
 */

import { describe, it, expect } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import agentsFr from "../../../locales/fr/agents.json";
import i18n, { i18nReady } from "../../../i18n.ts";
import type { RunTurnRow } from "../../../lib/run-transcript-facts.ts";
import { formatWindowPercent } from "@appstrate/ui/context-window";
import { formatDuration } from "../../../lib/format-duration.ts";
import { formatNumber } from "../../../lib/format-number.ts";
import { RunTurnsDetail } from "../run-turns-detail.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const WINDOW = 200_000;

/**
 * A turn as the runner emits it: it states the window it ran against, which is
 * now the table's only source for the denominator.
 */
function turn(index: number, contextTokens: number): RunTurnRow {
  return { ...windowlessTurn(index, contextTokens), contextWindow: WINDOW };
}

/** A turn with the window key ABSENT — a run predating it, or an unsizable model. */
function windowlessTurn(index: number, contextTokens: number): RunTurnRow {
  return {
    index,
    contextTokens,
    inputTokens: contextTokens,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    latencyMs: 1_500,
  };
}

/** Peak 100k = half the window, so window- and peak-relative bars differ. */
const TURNS = [turn(0, 50_000), turn(1, 100_000)];
/** The same series from a runner that stated no window. */
const WINDOWLESS_TURNS = [windowlessTurn(0, 50_000), windowlessTurn(1, 100_000)];

function render(turns: RunTurnRow[]): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <RunTurnsDetail turns={turns} />
    </I18nextProvider>,
  );
}

describe("TurnsTable with a known context window", () => {
  const html = render(TURNS);

  it("renders the `%` column with each turn's share of the WINDOW", () => {
    // The window is read off the turns by `readRunContext` — the run DTO
    // carries none.
    expect(html).toContain(agentsFr["run.turnContextShare"]);
    expect(html).toContain(formatWindowPercent(0.25, i18n.language));
    expect(html).toContain(formatWindowPercent(0.5, i18n.language));
  });

  it("normalizes the bars on the window, so the widest is NOT automatically full", () => {
    expect(html).toContain('style="width:25%"');
    expect(html).toContain('style="width:50%"');
    expect(html).not.toContain('style="width:100%"');
  });

  it("shows no fallback notice, and tints the bars with the window accent", () => {
    expect(html).not.toContain(agentsFr["run.turnsPeakRelativeHint"]);
    expect(html).toContain("bg-primary/15");
  });

  it("normalizes on the LAST stated window after a mid-run model swap", () => {
    // Swap down 1M → 200k. Against the widest window seen, the two turns would
    // read 90 % and 19 %; against the one in force they read 100 % (clamped)
    // and 95 %.
    const swapped = render([
      { ...turn(0, 900_000), contextWindow: 1_000_000 },
      { ...turn(1, 190_000), contextWindow: 200_000 },
    ]);
    expect(swapped).toContain(formatWindowPercent(0.95, i18n.language));
    expect(swapped).not.toContain(formatWindowPercent(0.19, i18n.language));
    expect(swapped).toContain('style="width:95%"');
  });
});

describe("TurnsTable durations", () => {
  /** The text of each cell of a turn's row, its index left out. */
  const cells = (row: RunTurnRow): string[] =>
    [...render([row]).matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(([, cell]) =>
      cell!.replace(/<[^>]*>/g, ""),
    );

  it("shows the wait for the first token before the latency, under its own header", () => {
    expect(cells({ ...turn(0, 50_000), timeToFirstTokenMs: 820 }).slice(-2)).toEqual([
      formatDuration(820),
      formatDuration(1_500),
    ]);
    const headers = [...render(TURNS).matchAll(/<th [^>]*scope="col"[^>]*>(.*?)<\/th>/g)];
    expect(headers.slice(-2).map(([, header]) => header)).toEqual([
      agentsFr["run.turnFirstToken"],
      agentsFr["run.turnLatency"],
    ]);
  });

  it("shows a dash for a wait not observed, and 0 for one that is", () => {
    const wait = (row: RunTurnRow) => cells(row).slice(-2)[0];
    expect(wait(turn(0, 50_000))).toBe("—");
    expect(wait({ ...turn(0, 50_000), timeToFirstTokenMs: 0 })).toBe(formatDuration(0));
  });
});

describe("TurnsTable without a context window", () => {
  const html = render(WINDOWLESS_TURNS);

  it("omits the `%` column rather than inventing a 200k denominator", () => {
    expect(html).not.toContain(agentsFr["run.turnContextShare"]);
    expect(html).not.toContain(formatWindowPercent(0.25, i18n.language));
  });

  it("falls back to the peak-relative bar so the breakdown stays readable", () => {
    expect(html).toContain('style="width:50%"');
    expect(html).toContain('style="width:100%"');
  });

  it("still lists the absolute token counts, in the interface's language", () => {
    expect(html).toContain(formatNumber(100_000));
    expect(html).not.toContain("100,000");
  });

  it("says so, instead of silently swapping the denominator under an unchanged header", () => {
    // Without this, a remote-origin run shows a full-width bar on its peak turn
    // under the same `Contexte (tokens)` header a windowed run uses — read as
    // "this turn filled the window". The absent `%` column is not a cue:
    // absence never is.
    expect(html).toContain(agentsFr["run.turnsPeakRelativeHint"]);
    // …and in colour too, so the two denominators are not the same picture.
    expect(html).not.toContain("bg-primary/15");
    expect(html).toContain("bg-muted-foreground/15");
  });
});
