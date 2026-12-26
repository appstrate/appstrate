// SPDX-License-Identifier: Apache-2.0

/** The pill of an exchange's runs: from two on, in words where there is room. */

import { describe, expect, it } from "bun:test";
import type { ConversationSummary } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { makeConversation, makeRun } from "../../test/run-fixture.ts";
import { render } from "../../test/render.tsx";
import { ExchangePill } from "../exchange-pill.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

function pill(over: Partial<ConversationSummary>, message_field: string | null = "message") {
  const run = makeRun({ message_field, conversation: makeConversation(over) });
  const html = render(<ExchangePill run={run} />);
  const [, spoken = ""] = html.split('<span class="sr-only">');
  return { html, spoken: spoken.replace(/<[^>]*>/g, "") };
}

describe("ExchangePill", () => {
  it("counts the messages, then what failed and what still goes", () => {
    expect(pill({ total: 2 }).spoken).toBe("2 messages");
    expect(pill({ total: 40, failed: 2, active: 1 }).spoken).toBe(
      "40 messages, 2 échecs, 1 en cours",
    );
  });

  it("counts runs for an agent that is not made to be talked to", () => {
    expect(pill({ total: 2, failed: 1 }, null).spoken).toBe("2 runs, 1 échec");
  });

  it("gives its words up for figures as its container narrows", () => {
    const { html, spoken } = pill({ total: 40, failed: 2 });
    expect(html).toContain('<span class="@xs:hidden">40</span>');
    expect(html).toContain('<span class="hidden @xs:inline">40 messages</span>');
    expect(html).toContain('<span class="@sm:hidden"> · 2</span>');
    expect(html).toContain('<span class="hidden @sm:inline"> · 2 échecs</span>');
    expect(spoken).toBe("40 messages, 2 échecs");
  });

  it("draws nothing for a lone run, nor for one in no exchange", () => {
    expect(pill({ total: 1 }).html).toBe("");
    expect(render(<ExchangePill run={makeRun()} />)).toBe("");
  });
});
