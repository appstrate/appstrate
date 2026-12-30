// SPDX-License-Identifier: Apache-2.0

/**
 * Which run this is, on two lines — the block the runs table's « Run » column
 * and `RunRow` both draw.
 */

import { describe, it, expect } from "bun:test";
import type { ReactElement } from "react";
import agentsFr from "../../locales/fr/agents.json";
import { RunIdentity } from "../run-identity.tsx";
import { RunRow } from "../run-row.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { makeRun, STARTED_AT } from "../../test/run-fixture.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import { formatDateField } from "../../lib/format-date.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

await i18nReady;
await i18n.changeLanguage("fr");

const AGENT = {
  name: "Rapport trimestriel",
  identity: { icon: "lucide:chart-bar", color: "blue" },
};
const START = formatDateField(STARTED_AT);
const render = (node: ReactElement) =>
  renderInSpace(node, { spanning: false, queryClient: memberSpaceClient([]) });

describe("RunIdentity with its agent", () => {
  const html = render(<RunIdentity run={makeRun()} agent={AGENT} />);

  it("leads with the agent's tile and name", () => {
    expect(html).toContain(AGENT.name);
    expect(html).toContain("bg-identity-blue-tile");
  });

  it("puts the number, the start and the duration under the name", () => {
    expect(html).toContain(`#42 · ${START}`);
    expect(html).toContain("4,2\u202fs");
  });

  it("cuts each line rather than wrap it, whole on hover", () => {
    for (const text of [AGENT.name, `#42 · ${START}`]) {
      expect(html).toMatch(new RegExp(`truncate[^>]*title="${text}"`));
    }
  });
});

describe("RunIdentity inside one agent", () => {
  const html = render(<RunIdentity run={makeRun()} />);

  it("leads with the number, without repeating the agent", () => {
    expect(html).toContain(">#42<");
    expect(html).not.toContain(AGENT.name);
    expect(html).not.toContain("bg-identity-");
  });

  it("puts the start under it", () => {
    expect(html).toContain(START);
  });
});

describe("RunIdentity, whatever the context", () => {
  it("shows no number for a run the platform has not numbered", () => {
    const withAgent = render(<RunIdentity run={makeRun({ runNumber: null })} agent={AGENT} />);
    expect(withAgent).not.toContain("#");
    expect(withAgent).toContain(START);
    const alone = render(<RunIdentity run={makeRun({ runNumber: null })} />);
    expect(alone).not.toContain("#");
    expect(alone).toContain(START);
  });

  it("says the start is pending before the run has one", () => {
    const html = render(<RunIdentity run={makeRun({ started_at: null })} agent={AGENT} />);
    expect(html).toContain(`#42 · ${agentsFr["dashboard.runPending"]}`);
  });

  it("explains a missing link on the first line", () => {
    const html = render(
      <RunIdentity run={makeRun({ packageId: null, package_ephemeral: false })} agent={AGENT} />,
    );
    expect(html).toContain(agentsFr["runs.deletedAgentBadge"]);
  });
});

describe("RunRow", () => {
  const rowIn = (grants: string[]) =>
    renderInSpace(
      <RunRow run={makeRun({ spaceId: "spc_a" })} agentName={AGENT.name} agent={AGENT.identity} />,
      { spanning: false, queryClient: memberSpaceClient([testSpace("spc_a", grants)]) },
    );

  it("draws the same block, and leads to the run", () => {
    const html = rowIn(["runs:read"]);
    expect(html).toContain(`#42 · ${START}`);
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1"');
  });

  it("leads nowhere where the run's page does not open", () => {
    const html = rowIn([]);
    expect(html).toContain(`#42 · ${START}`);
    expect(html).not.toContain("href=");
  });
});
