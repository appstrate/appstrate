// SPDX-License-Identifier: Apache-2.0

/** The row under a turn: its fixed height, its status region, its clock. */

import { describe, expect, it, jest } from "bun:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { formatDuration } from "@appstrate/core/format";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { transcriptBlocks, transcriptItems } from "../src/transcript/transcript-rows.ts";
import { InputLine } from "../src/transcript/turn.tsx";
import { turnClock } from "../src/transcript/turn-clock.ts";
import {
  ACTION_BAR_CLASS,
  TurnFooter,
  TurnModel,
  WorkingStatus,
} from "../src/transcript/turn-footer.tsx";
import { TurnLoader } from "../src/transcript/turn-loader.tsx";
import { installPlainDocument } from "./plain-document.ts";

const container = installPlainDocument();

type AssistantPart = Extract<PublicTranscriptEntry, { role: "assistant" }>["parts"][number];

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

/** What a turn that wrote `parts` holds. */
const wrote = (...parts: AssistantPart[]) =>
  transcriptBlocks(
    transcriptItems(
      [{ id: "1", turn_id: "trn_1", kind: "message", role: "assistant", parts }],
      [],
      { running: true },
    ),
  );
const called = (name: string) =>
  wrote({ type: "tool_call", id: "c", name, arguments: { scope: "@acme", name: "digest" } });
const saying = (content: string) => wrote({ type: "text", content });

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("TurnLoader", () => {
  it("is the spark, then since when the turn runs, neither announced", () => {
    const html = renderToStaticMarkup(<TurnLoader startedAt={ago(12_500)} />);
    expect(html).toMatch(
      /^<span aria-hidden="true" class="spark".*<span aria-hidden="true" class="[^"]*tabular-nums">12\ssec<\/span>$/,
    );
    expect(renderToStaticMarkup(<TurnLoader startedAt={undefined} />)).not.toContain("tabular");
  });
});

describe("WorkingStatus", () => {
  const status = (blocks = wrote(), startedAt?: string, starting?: boolean) =>
    renderToStaticMarkup(
      <WorkingStatus startedAt={startedAt} blocks={blocks} starting={starting} />,
    );

  it("is one status region that says the model thinks when nothing above does", () => {
    const idle = status();
    expect(idle.split('role="status"')).toHaveLength(2);
    expect(idle).toContain('data-testid="turn-status"');
    expect(idle).toContain('class="spark"');
    expect(idle).toContain('shimmer-text">reasoning.running<');
    expect(announced(idle)).toEqual(["reasoning.running"]);
  });

  it("says that the run starts until its model is asked", () => {
    const starts = status(wrote(), undefined, true);
    expect(starts).toContain('shimmer-text">run.booting<');
    expect(announced(starts)).toEqual(["run.booting"]);
  });

  it("only announces what the lines above it show: a call, a run, a text", () => {
    for (const [blocks, step] of [
      [called("search"), "tool.name.search"],
      [called("start_run"), "@acme/digest"],
      [saying("Here"), "turn.writing"],
    ] as const) {
      const html = status(blocks);
      expect(html).toContain('role="status"');
      expect(html).not.toContain("spark");
      expect(html).not.toContain("shimmer-text");
      expect(announced(html)).toEqual([step]);
    }
  });

  it("says that the model thinks once a text stops growing, until it grows again", async () => {
    jest.useFakeTimers();
    const box = container();
    const root = createRoot(box);
    const draw = (text: string) =>
      act(async () => root.render(<WorkingStatus startedAt={undefined} blocks={saying(text)} />));
    const pass = (ms: number) => act(async () => jest.advanceTimersByTime(ms));
    const thinks = () => box.textContent.includes("reasoning.running");
    try {
      await draw("He");
      await pass(1900);
      // Drawn again as it was: another part of the message came.
      await draw("He");
      expect(thinks()).toBe(false);
      await pass(100);
      expect(thinks()).toBe(true);
      await draw("Here");
      expect(thinks()).toBe(false);
      await pass(1900);
      await draw("Here it");
      await pass(1900);
      expect(thinks()).toBe(false);
    } finally {
      await act(async () => root.unmount());
      jest.useRealTimers();
    }
  });

  it("counts since the turn's start after its text, and only while it shows one", () => {
    expect(status(wrote(), ago(12_500))).toMatch(
      /reasoning\.running<.*<span aria-hidden="true" class="[^"]*tabular-nums">12\ssec</,
    );
    expect(status()).not.toContain("tabular-nums");
    for (const blocks of [called("search"), called("start_run"), saying("Here")])
      expect(status(blocks, ago(12_500))).not.toContain("tabular-nums");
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
