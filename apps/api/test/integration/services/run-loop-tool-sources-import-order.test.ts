// SPDX-License-Identifier: Apache-2.0

/**
 * `state/runs.ts` reaches the run-loop tool sources through the run launcher, and the tool sources
 * reach `state/runs.ts` back: loaded in that order, nothing on the tool-source side may read a
 * binding of the cycle while its module initialises.
 */

import * as runsState from "../../../src/services/state/runs.ts";
import { openRunToolSources } from "../../../src/services/run-loop/tool-sources/index.ts";
import { describe, expect, it } from "bun:test";
import { buildRunTools } from "../../../src/services/run-tools-mcp.ts";

describe("run-loop tool sources, loaded after state/runs.ts", () => {
  it("load, and build the platform's run tools", () => {
    expect(typeof runsState.getRecentRuns).toBe("function");
    expect(typeof openRunToolSources).toBe("function");
    const tools = buildRunTools(
      {
        id: "run_1",
        orgId: "org_1",
        spaceId: "spc_1",
        packageId: "@acme/agent",
        userId: null,
        endUserId: null,
      } as never,
      { hosted: true },
    );
    expect(tools.map((t) => t.descriptor.name)).toContain("run_history");
  });
});
