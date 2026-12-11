// SPDX-License-Identifier: Apache-2.0

/**
 * The page's memory of a conversation seen in its scope. A static render runs no effect and no
 * second render of its own; a render-phase update re-renders the same instance with its state
 * kept, so a probe whose inputs change between its renders plays a row that changes while open.
 */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { StudioSpace } from "../../lib/addresses";
import { useConversationScope } from "./use-conversation-scope.ts";

type Input = { id?: string; spaceIds?: readonly string[]; space: StudioSpace | null };

/** The outcome of each render of one instance, fed `inputs` in turn (the last one repeats). */
function outcomes(...inputs: Input[]): string[] {
  const seen: string[] = [];
  function Probe() {
    const { id, spaceIds, space } = inputs[Math.min(seen.length, inputs.length - 1)]!;
    const { outcome } = useConversationScope(id, spaceIds, space);
    seen.push(outcome);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  return seen;
}

describe("useConversationScope", () => {
  it("answers not-found for a conversation first met outside the space (a cold open)", () => {
    expect(outcomes({ id: "chs_1", spaceIds: ["spc_b"], space: "spc_a" })).toEqual(["notFound"]);
  });

  it("shows one in scope, or not read yet", () => {
    expect(outcomes({ id: "chs_1", spaceIds: ["spc_a"], space: "spc_a" })).toContain("show");
    expect(outcomes({ id: "chs_1", spaceIds: undefined, space: "spc_a" })).toEqual(["show"]);
  });

  it("sends one that leaves the space while open to « Tous les espaces »", () => {
    expect(
      outcomes(
        { id: "chs_1", spaceIds: [], space: "spc_a" },
        { id: "chs_1", spaceIds: ["spc_b"], space: "spc_a" },
      ),
    ).toEqual(["show", "toAll"]);
  });

  it("keeps the memory to its conversation: another one opened cold is not found", () => {
    expect(
      outcomes(
        { id: "chs_1", spaceIds: ["spc_a"], space: "spc_a" },
        { id: "chs_2", spaceIds: ["spc_b"], space: "spc_a" },
      ),
    ).toEqual(["show", "notFound"]);
  });

  it("keeps the memory to its scope: the same conversation under another space is cold", () => {
    expect(
      outcomes(
        { id: "chs_1", spaceIds: ["spc_a"], space: "spc_a" },
        { id: "chs_1", spaceIds: ["spc_a"], space: "spc_c" },
      ),
    ).toEqual(["show", "notFound"]);
  });
});
