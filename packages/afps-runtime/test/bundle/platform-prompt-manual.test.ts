// SPDX-License-Identifier: Apache-2.0

/** The manual of the tools that act on the platform itself: told to the runs that hold them alone. */

import { describe, expect, it } from "bun:test";
import { renderPlatformPrompt, type PlatformPromptOptions } from "../../src/bundle/index.ts";

const render = (over: Partial<PlatformPromptOptions> = {}, runId = "run_x") =>
  renderPlatformPrompt({
    template: "Answer.",
    context: { runId, input: {} },
    hostedWorkspace: "none",
    launchedAt: new Date("2026-12-23T10:00:00Z"),
    timeoutSeconds: 600,
    ...over,
  });
const appstrateManual = { namespace: "appstrate_platform", instructions: "Use `search` first." };
const HEADING = "## Tools of the Appstrate platform";

describe("the manual of the platform's own tools", () => {
  it("is a section of its own, naming the prefix the tools carry", () => {
    const { systemPrompt } = render({ appstrateManual });
    expect(systemPrompt.split(HEADING)).toHaveLength(2);
    expect(systemPrompt).toContain("`appstrate_platform__search`");
    expect(systemPrompt).toContain("Use `search` first.");
  });

  it("is the same from one run to the next", () => {
    expect(render({ appstrateManual }, "run_a").systemPrompt).toBe(
      render({ appstrateManual }, "run_b").systemPrompt,
    );
  });

  it("leaves nothing in the prompt of a run without them", () => {
    expect(render().systemPrompt).not.toContain(HEADING);
  });
});
