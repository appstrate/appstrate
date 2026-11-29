// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  ASSISTANT_MESSAGE_CLASS,
  COMPOSER_INPUT_CLASS,
  COMPOSER_FIELD_CLASS,
  COMPOSER_ROW_CLASS,
  COMPOSER_PLACEHOLDER_CLASS,
  COMPOSER_TOOLS_CLASS,
  DISCLAIMER_CLASS,
  MARKDOWN_PROSE_CLASS,
  NEW_CONVERSATION_CLASS,
  NOTE_TEXT_CLASS,
  READING_TEXT_CLASS,
  READING_TEXT_DENSE_CLASS,
  SEARCH_INPUT_CLASS,
  THREAD_VIEWPORT_CLASS,
  USER_MESSAGE_CLASS,
} from "../src/ui/phone-text.ts";

it("keeps the composer and search at 1rem on touch in both orientations", () => {
  for (const classes of [COMPOSER_INPUT_CLASS, SEARCH_INPUT_CLASS]) {
    expect(classes.split(" ")).toContain("text-base");
    expect(classes.split(/\s+/).filter((t) => /^(?:[a-z-]+:)?text-(?:xs|sm)$/.test(t))).toEqual(
      classes.includes("desktop-pointer:text-sm") ? ["desktop-pointer:text-sm"] : [],
    );
  }
  // The shared Input defaults to md:text-sm.
  expect(SEARCH_INPUT_CLASS.split(" ")).toContain("md:text-base");
});

it("sizes the conversation's text alike, by pointer and never by width", () => {
  for (const classes of [
    COMPOSER_INPUT_CLASS,
    COMPOSER_PLACEHOLDER_CLASS,
    USER_MESSAGE_CLASS,
    ASSISTANT_MESSAGE_CLASS,
  ]) {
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
    const tokens = MARKDOWN_PROSE_CLASS.split(/\s+/);
    expect(tokens).toContain("prose-base");
    expect(tokens).toContain("desktop-pointer:prose-sm");
    expect(tokens).not.toContain("md:prose-sm");
    expect(tokens).not.toContain("prose-sm");
  });

  it("keeps code blocks at 14 px on touch and 12 px under a fine pointer", () => {
    expect(MARKDOWN_PROSE_CLASS).toContain("[&_pre]:text-sm");
    expect(MARKDOWN_PROSE_CLASS).toContain("desktop-pointer:[&_pre]:text-xs");
    expect(MARKDOWN_PROSE_CLASS).not.toContain("md:[&_pre]:text-xs");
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

describe("composer row", () => {
  it("is one line on a phone, always, and two from md up", () => {
    const row = COMPOSER_ROW_CLASS.split(/\s+/);
    expect(row).not.toContain("flex-wrap");
    expect(row).toContain("md:flex-wrap");
    // The field is the line's stretchy cell on a phone and a line of its own from md.
    expect(COMPOSER_FIELD_CLASS.split(/\s+/)).toContain("max-md:flex-1");
    expect(COMPOSER_FIELD_CLASS.split(/\s+/)).toContain("md:basis-full");
    // Empty, a narrow screen's placeholder is one line, never two.
    expect(COMPOSER_PLACEHOLDER_CLASS.split(/\s+/)).toContain("truncate");
    expect(COMPOSER_INPUT_CLASS.split(/\s+/)).toContain("text-base");
  });

  it('keeps the phone\'s line to the "+", the field and send: the model is in the panel', () => {
    expect(COMPOSER_TOOLS_CLASS.split(/\s+/)).toContain("max-md:flex-none");
  });
});

describe("the sidebar's search and new-conversation row", () => {
  it("shows the search as a filled field with no border on every format, the rows' height", () => {
    const tokens = SEARCH_INPUT_CLASS.split(/\s+/);
    expect(tokens).toContain("bg-muted");
    expect(tokens).toContain("border-0");
    expect(tokens).toContain("h-11");
    expect(tokens).toContain("desktop-pointer:h-8");
    expect(tokens.filter((t) => /^(max-)?md:/.test(t))).toEqual(["md:text-base"]);
  });

  it("aligns the new-conversation row to the left, as the conversations are", () => {
    expect(NEW_CONVERSATION_CLASS).toContain("max-md:justify-start");
  });
});
