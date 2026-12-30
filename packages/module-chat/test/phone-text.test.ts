// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  COMPOSER_INPUT_CLASS,
  DISCLAIMER_CLASS,
  NEW_CONVERSATION_CLASS,
  NOTE_TEXT_CLASS,
  READING_TEXT_CLASS,
  READING_TEXT_DENSE_CLASS,
  SEARCH_INPUT_CLASS,
  THREAD_VIEWPORT_CLASS,
} from "../src/ui/phone-text.ts";
import { COMPOSER_TEXT_CLASS } from "@appstrate/ui/composer/composer-skeleton";
import { AgentTurnBody, UserBubble } from "@appstrate/ui/transcript/turn";
import { TRANSCRIPT_PROSE_CLASS } from "@appstrate/ui/transcript/transcript-markdown";

it("keeps the composer and search at 1rem on touch in both orientations", () => {
  for (const classes of [COMPOSER_TEXT_CLASS, SEARCH_INPUT_CLASS]) {
    expect(classes.split(" ")).toContain("text-base");
    expect(classes.split(/\s+/).filter((t) => /^(?:[a-z-]+:)?text-(?:xs|sm)$/.test(t))).toEqual(
      classes.includes("desktop-pointer:text-sm") ? ["desktop-pointer:text-sm"] : [],
    );
  }
  // The shared Input defaults to md:text-sm.
  expect(SEARCH_INPUT_CLASS.split(" ")).toContain("md:text-base");
});

const classesOf = (side: typeof UserBubble) =>
  /class="([^"]*)"/.exec(renderToStaticMarkup(createElement(side, null, "x")))![1]!;

it("sizes the conversation's text alike, by pointer and never by width", () => {
  for (const classes of [COMPOSER_TEXT_CLASS, classesOf(UserBubble), classesOf(AgentTurnBody)]) {
    const tokens = classes.split(/\s+/);
    expect(tokens).toContain("text-base");
    expect(tokens).toContain("desktop-pointer:text-sm");
    expect(tokens).not.toContain("md:text-sm");
  }
});

it("keeps running text outside the conversation turns on the width axis", () => {
  expect(READING_TEXT_CLASS.split(" ")).toEqual(["text-base", "md:text-sm"]);
});

describe("markdown prose", () => {
  it("is the base prose size on touch and the small one under a fine pointer", () => {
    const tokens = TRANSCRIPT_PROSE_CLASS.split(/\s+/);
    expect(tokens).toContain("prose-base");
    expect(tokens).toContain("desktop-pointer:prose-sm");
    expect(tokens).not.toContain("md:prose-sm");
    expect(tokens).not.toContain("prose-sm");
  });

  it("keeps code blocks at 14 px on touch and 12 px under a fine pointer", () => {
    expect(TRANSCRIPT_PROSE_CLASS).toContain("[&_pre]:text-sm");
    expect(TRANSCRIPT_PROSE_CLASS).toContain("desktop-pointer:[&_pre]:text-xs");
    expect(TRANSCRIPT_PROSE_CLASS).not.toContain("md:[&_pre]:text-xs");
  });
});

describe("thread layout on a phone", () => {
  it("the transcript keeps its scroll to itself", () => {
    expect(THREAD_VIEWPORT_CLASS.split(/\s+/)).toContain("overscroll-contain");
  });

  it('has no disclaimer under the composer on a phone: it is in the "+" panel', () => {
    expect(DISCLAIMER_CLASS.split(/\s+/)).toContain("max-md:hidden");
  });
});

describe("secondary text", () => {
  it("is 14 px on a phone, never the 12 px of the dense size", () => {
    expect(NOTE_TEXT_CLASS.split(" ")).toContain("text-sm");
    expect(READING_TEXT_DENSE_CLASS.split(" ")).toEqual(["text-base", "md:text-xs"]);
    expect(NOTE_TEXT_CLASS.split(/\s+/)).toContain("md:text-xs");
  });
});

describe("the composer's field", () => {
  it("has the text of every message's box, on the element that holds it", () => {
    for (const token of COMPOSER_TEXT_CLASS.split(" ")) {
      const [utility, ...variants] = token.split(":").reverse();
      const held = [...variants.reverse(), "[&_.aui-lexical-input]", utility].join(":");
      expect(COMPOSER_INPUT_CLASS.split(" ")).toContain(held);
    }
  });
});

describe("the sidebar's search and new-conversation row", () => {
  it("shows the search as a filled field with no border, the same on every format", () => {
    const tokens = SEARCH_INPUT_CLASS.split(" ");
    expect(tokens).toEqual(expect.arrayContaining(["bg-muted", "border-0", "h-11"]));
    expect(tokens.filter((t) => t.includes("md:"))).toEqual(["md:text-base"]);
  });

  it("aligns the new-conversation row to the left, as the conversations are", () => {
    expect(NEW_CONVERSATION_CLASS).toContain("max-md:justify-start");
  });
});
