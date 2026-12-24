// SPDX-License-Identifier: Apache-2.0

/** The Conversation dimension of the Agents page: what the address carries, and what it leaves. */

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../i18n.ts";
import { narrowingCount, readerFiltered } from "../../lib/list-filters.ts";
import { urlListParams } from "../../lib/list-params.ts";
import type { CardItem } from "../../lib/package-card-item.ts";
import { render } from "../../test/render.tsx";
import { useAgentInteractionFilter } from "../use-agent-interaction-filter.ts";

await i18nReady;

const agents: CardItem[] = [
  { id: "@acme/talks", displayName: "Talks", type: "agent", interactionMode: "conversation" },
  { id: "@acme/works", displayName: "Works", type: "agent", interactionMode: null },
];

/** The dimension at `?search`, and the address a pick leads to. */
function at(search: string) {
  let params = new URLSearchParams(search);
  const list = urlListParams(params, (update) => void (params = update(params)), ["interaction"]);
  let read!: ReturnType<typeof useAgentInteractionFilter>;
  function Probe() {
    read = useAgentInteractionFilter(list);
    return null;
  }
  render(<Probe />);
  return {
    shown: read.narrow(agents).map((agent) => agent.id),
    filter: read.filter,
    pick: (value: string) => {
      read.filter.onChange([value]);
      return params.toString();
    },
  };
}

describe("the Conversation filter", () => {
  it("keeps every agent at rest, and is no filter the reader set", () => {
    const { shown, filter } = at("");
    expect(shown).toEqual(["@acme/talks", "@acme/works"]);
    expect(readerFiltered([filter])).toBe(false);
    expect(filter.options.map((option) => option.value)).toEqual(["all", "conversation", "other"]);
  });

  it("narrows to the side the address names, and counts", () => {
    expect(at("interaction=conversation").shown).toEqual(["@acme/talks"]);
    expect(at("interaction=other").shown).toEqual(["@acme/works"]);
    expect(narrowingCount([at("interaction=other").filter])).toBe(1);
  });

  it("writes the picked side in the address, and nothing for « Tous »", () => {
    expect(at("").pick("conversation")).toBe("interaction=conversation");
    expect(at("interaction=conversation").pick("all")).toBe("");
  });

  it("ignores a value it does not know", () => {
    expect(at("interaction=form").shown).toHaveLength(2);
  });
});
