// SPDX-License-Identifier: Apache-2.0

/** What stands for a run's lines before they are read. SSR only: the read's effect does not run. */

import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { NestedRunHostContext } from "../src/transcript/nested-run-host.ts";
import { OpenRunScope, RunWork } from "../src/transcript/run-work.tsx";
import { useRunWork } from "../src/transcript/use-run-work.ts";

const host = { orgId: "org_1", spaceId: "spc_1", readPage: async () => null };

function Work({ loading }: { loading?: React.ReactNode }) {
  const work = useRunWork({
    runId: "run_1",
    spaceId: "spc_1",
    read: true,
    status: "running",
    goes: true,
  });
  return <RunWork work={work} loading={loading} />;
}

const render = (node: React.ReactNode) =>
  renderToStaticMarkup(<NestedRunHostContext value={host}>{node}</NestedRunHostContext>);

describe("RunWork, its run being read", () => {
  it("says so in words, or stands its host's node there", () => {
    expect(render(<Work />)).toContain("transcript.run.loading");
    expect(render(<Work loading={<hr />} />)).toBe("<hr/>");
  });

  it("says a run already open above, whatever stands for one being read", () => {
    const html = render(
      <OpenRunScope runId="run_1">
        <Work loading={<hr />} />
      </OpenRunScope>,
    );
    expect(html).toContain("transcript.run.alreadyOpen");
    expect(html).not.toContain("<hr/>");
  });
});
