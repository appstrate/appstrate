// SPDX-License-Identifier: Apache-2.0

/** The row under a turn: its fixed height, its status region, its clock. */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { formatDuration } from "@appstrate/core/format";
import { InputLine } from "../src/transcript/turn.tsx";
import { turnClock } from "../src/transcript/turn-clock.ts";
import {
  ACTION_BAR_CLASS,
  TurnFooter,
  TurnModel,
  WorkingStatus,
} from "../src/transcript/turn-footer.tsx";

const tokens = (classes: string) => classes.split(/\s+/);
const classOf = (html: string) => tokens(/class="([^"]*)"/.exec(html)![1]!);
/** What assistive tech reads. */
const announced = (html: string) =>
  [...html.matchAll(/sr-only">([^<]*)</g)].map(([, text]) => text);

describe("turnClock", () => {
  it("shows nothing before a second, nor without a time", () => {
    expect(turnClock(undefined, "fr")).toBeUndefined();
    expect(turnClock(0, "fr")).toBeUndefined();
    expect(turnClock(999, "fr")).toBeUndefined();
  });

  it("shows whole seconds from a second on, in the page's language", () => {
    expect(turnClock(1000, "en")).toMatch(/^1\ssec$/);
    expect(turnClock(12_900, "fr")).toMatch(/^12\ss$/);
    expect(turnClock(75_400, "fr")).toBe(formatDuration(75_000, "fr"));
  });
});

describe("TurnFooter", () => {
  it("has one height, empty or not, tall enough for a 44 px button on touch", () => {
    const empty = renderToStaticMarkup(<TurnFooter />);
    const full = renderToStaticMarkup(<TurnFooter>Copy</TurnFooter>);
    expect(classOf(empty)).toEqual(classOf(full));
    expect(classOf(empty)).toContain("h-11");
    expect(classOf(empty)).toContain("desktop-pointer:h-7");
  });

  it("shows its actions on touch, on hover or focus under a mouse", () => {
    const list = tokens(ACTION_BAR_CLASS);
    expect(list).not.toContain("opacity-0");
    expect(list).toContain("desktop-pointer:opacity-0");
    expect(list).toContain("desktop-pointer:group-hover:opacity-100");
    expect(list).toContain("desktop-pointer:focus-within:opacity-100");
  });
});

describe("WorkingStatus", () => {
  const status = (step?: string, startedAt?: string) =>
    renderToStaticMarkup(<WorkingStatus startedAt={startedAt} step={step} />);

  it("is one status region that says the model thinks, or announces the step in progress", () => {
    const idle = status();
    expect(idle.split('role="status"')).toHaveLength(2);
    expect(idle).toContain('data-testid="turn-status"');
    expect(announced(idle)).toEqual(["reasoning.running"]);
    const onStep = status("Search");
    expect(announced(onStep)).toEqual(["Search"]);
    // What is seen stays.
    expect(onStep).toContain('shimmer-text">reasoning.running<');
  });

  it("counts since the turn's start, out of what is announced; nothing without one", () => {
    const html = status(undefined, new Date(Date.now() - 12_500).toISOString());
    expect(html).toMatch(/<span aria-hidden="true" class="[^"]*tabular-nums">12\ssec</);
    expect(status()).not.toContain("tabular-nums");
  });
});

describe("TurnModel", () => {
  it("names the model and its connection, and reads as its sentence", () => {
    const html = renderToStaticMarkup(
      <TurnModel model="Sonnet" connection="Team key" sentence="Answered by Sonnet" />,
    );
    expect(html).toContain('title="Answered by Sonnet"');
    expect(html).toContain('<span aria-hidden="true">Sonnet · Team key</span>');
    expect(announced(html)).toEqual(["Answered by Sonnet"]);
    const alone = renderToStaticMarkup(<TurnModel model="Sonnet" sentence="s" />);
    expect(alone).toContain('<span aria-hidden="true">Sonnet</span>');
  });
});

describe("InputLine", () => {
  it("is a button on a line as tall as an activity's", () => {
    const html = renderToStaticMarkup(<InputLine label="Input · 2 fields" onOpen={() => {}} />);
    expect(classOf(html)).toContain("h-10");
    expect(classOf(html)).toContain("desktop-pointer:h-8");
    expect(html).toMatch(/<button[^>]*type="button"[^>]*>.*Input · 2 fields/);
  });

  it("is plain words where its values open nowhere", () => {
    const html = renderToStaticMarkup(<InputLine label="Input · 2 fields" />);
    expect(html).toContain("Input · 2 fields");
    expect(html).not.toContain("<button");
  });
});
