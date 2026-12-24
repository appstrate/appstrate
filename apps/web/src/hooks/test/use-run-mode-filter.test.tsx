// SPDX-License-Identifier: Apache-2.0

/** « Mode » of a run list: what the address carries, and what the request is told. */

import { describe, expect, it } from "bun:test";
import { i18nReady } from "../../i18n.ts";
import { narrowingCount, readerFiltered } from "../../lib/list-filters.ts";
import { urlListParams } from "../../lib/list-params.ts";
import { render } from "../../test/render.tsx";
import { useRunModeFilter } from "../use-run-mode-filter.ts";

await i18nReady;

/** The dimension at `?search`, and the address a pick leads to. */
function at(search: string) {
  let params = new URLSearchParams(search);
  const list = urlListParams(params, (update) => void (params = update(params)), ["mode"]);
  let read!: ReturnType<typeof useRunModeFilter>;
  function Probe() {
    read = useRunModeFilter(list);
    return null;
  }
  render(<Probe />);
  return {
    ...read,
    pick: (value: string) => {
      read.filter.onChange([value]);
      return params.toString();
    },
  };
}

describe("the mode of a run list", () => {
  it("asks nothing at rest, nor for a value it does not know", () => {
    for (const search of ["", "mode=form"]) {
      const { inConversation, filter } = at(search);
      expect(inConversation).toBeUndefined();
      expect(filter.values).toEqual(["all"]);
      expect(readerFiltered([filter])).toBe(false);
    }
  });

  it("asks for one side, and counts as a filter", () => {
    expect(at("mode=conversation").inConversation).toBe(true);
    expect(at("mode=task").inConversation).toBe(false);
    expect(narrowingCount([at("mode=task").filter])).toBe(1);
  });

  it("writes the picked side in the address, and nothing for « Tout »", () => {
    expect(at("").pick("task")).toBe("mode=task");
    expect(at("mode=task").pick("conversation")).toBe("mode=conversation");
    expect(at("mode=conversation").pick("all")).toBe("");
  });
});
