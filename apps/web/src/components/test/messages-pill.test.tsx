// SPDX-License-Identifier: Apache-2.0

/** The pill of a conversation's messages: from two on, in words where there is room. */

import { describe, expect, it } from "bun:test";
import type { ConversationSummary } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { heldConversation } from "../../lib/run-conversation.ts";
import { makeConversation, makeRun } from "../../test/run-fixture.ts";
import { render } from "../../test/render.tsx";
import { MessagesPill } from "../messages-pill.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

function pill(over: Partial<ConversationSummary>) {
  const run = makeRun({ conversation: makeConversation(over) });
  const html = render(<MessagesPill conversation={heldConversation(run)} />);
  const [, spoken = ""] = html.split('<span class="sr-only">');
  return { html, spoken: spoken.replace(/<[^>]*>/g, "") };
}

describe("MessagesPill", () => {
  it("counts the messages, then what failed and what still goes", () => {
    expect(pill({ total: 2 }).spoken).toBe("2 messages");
    expect(pill({ total: 40, failed: 2, active: 1 }).spoken).toBe(
      "40 messages, 2 échecs, 1 en cours",
    );
  });

  it("gives its words up for figures as its container narrows", () => {
    const { html, spoken } = pill({ total: 40, failed: 2 });
    expect(html).toContain('<span class="@xs:hidden">40</span>');
    expect(html).toContain('<span class="hidden @xs:inline">40 messages</span>');
    expect(html).toContain('<span class="@sm:hidden"> · 2</span>');
    expect(html).toContain('<span class="hidden @sm:inline"> · 2 échecs</span>');
    expect(spoken).toBe("40 messages, 2 échecs");
  });

  it("draws nothing for a lone message, nor for a run in no conversation", () => {
    expect(pill({ total: 1 }).html).toBe("");
    expect(heldConversation(makeRun())).toBeNull();
  });
});
