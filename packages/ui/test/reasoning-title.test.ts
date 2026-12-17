// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { reasoningSaysMore, reasoningTitle } from "../src/transcript/reasoning-title.ts";

describe("reasoningTitle", () => {
  it("is the first line with words, without its markdown", () => {
    expect(reasoningTitle("\n\n**Listing the agents**\n\nThen count them.")).toBe(
      "Listing the agents",
    );
    expect(reasoningTitle("## Plan\nstep")).toBe("Plan");
    expect(reasoningTitle("- Read the [docs](https://x.test) first")).toBe("Read the docs first");
    expect(reasoningTitle("> _Check_ the `list_agents` result")).toBe(
      "Check the list_agents result",
    );
  });

  it("skips lines made of marks alone, and is empty without words", () => {
    expect(reasoningTitle("**\nReal line")).toBe("Real line");
    expect(reasoningTitle("  \n---\n")).toBe("---");
    expect(reasoningTitle(" \n ")).toBe("");
  });
});

describe("reasoningSaysMore", () => {
  it("is false for a text that is its title alone", () => {
    expect(reasoningSaysMore("Le run est terminé, je résume.")).toBe(false);
  });

  it("is false for a title among blank lines", () => {
    expect(reasoningSaysMore("\n  \nLe run est terminé.\n\n  \n")).toBe(false);
  });

  it("is false for a title whose other lines are markdown marks only", () => {
    expect(reasoningSaysMore("**Le run est terminé.**\n**\n> \n``")).toBe(false);
  });

  it("is true once a second line holds words", () => {
    expect(reasoningSaysMore("**Le run est terminé.**\n\nJe résume les sorties.")).toBe(true);
  });
});
