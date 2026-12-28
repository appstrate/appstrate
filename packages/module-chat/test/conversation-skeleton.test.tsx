// SPDX-License-Identifier: Apache-2.0

/**
 * A saved conversation's wait stands where the thread will: its 42rem column,
 * then a writer's composer and the line under it, or a reader's read-only note.
 */

import { describe, expect, it } from "bun:test";
import type * as React from "react";
import { renderToString } from "react-dom/server";

import { TurnFooter } from "@appstrate/ui/transcript/turn-footer";
import { USER_ACTION_BAR_CLASS } from "../src/ui/touch-targets.ts";
import { ConversationSkeleton } from "../src/ui/conversation-skeleton.tsx";

describe("ConversationSkeleton", () => {
  it("draws the turns in the thread's 42rem column, announced once", () => {
    const html = renderToString(
      <ConversationSkeleton label="Chargement" placeholder="Écrire" disclaimer="Vérifiez" />,
    );
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-label="Chargement"');
    expect(html).toContain("max-w-2xl");
    expect(html).not.toContain("max-w-3xl");
  });

  it("holds the row under each side, as tall as the live one", () => {
    const html = renderToString(
      <ConversationSkeleton label="Chargement" placeholder="Écrire" disclaimer="Vérifiez" />,
    );
    const empty = (row: React.ReactElement) => html.split(renderToString(row)).length - 1;
    expect(empty(<TurnFooter />)).toBe(2);
    expect(empty(<div className={USER_ACTION_BAR_CLASS} />)).toBe(2);
  });

  it("gives a writer the composer, its placeholder and the line under it", () => {
    const html = renderToString(
      <ConversationSkeleton label="Chargement" placeholder="Écrire" disclaimer="Vérifiez" />,
    );
    expect(html).toContain("Écrire");
    expect(html).toContain("min-h-9");
    expect(html).toContain("Vérifiez");
    expect(html).not.toContain("h-[46px]");
  });

  it("gives a reader the read-only note's box, not a composer", () => {
    const html = renderToString(
      <ConversationSkeleton label="Chargement" placeholder={null} disclaimer="Vérifiez" />,
    );
    expect(html).toContain("h-[46px]");
    expect(html).not.toContain("min-h-9");
    expect(html).not.toContain("Vérifiez");
  });

  it("draws the phone composer as one line, the disclaimer under it from md up only", () => {
    const html = renderToString(
      <ConversationSkeleton label="Chargement" placeholder="Écrire" disclaimer="Vérifiez" />,
    );
    // The live phone composer has the disclaimer in its "+" panel, not under it.
    expect(html).toMatch(/class="[^"]*max-md:hidden[^"]*">Vérifiez/);
  });
});
