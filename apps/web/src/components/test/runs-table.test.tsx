// SPDX-License-Identifier: Apache-2.0

/**
 * The runs column set over the shared table.
 *
 * What is under test is the set itself — which facts get a column, what a
 * column shows when the run has nothing to put in it, and what a surface
 * subtracts when it already knows the answer.
 */

import { describe, it, expect } from "bun:test";
import type { EnrichedRun, RelatedRun } from "@appstrate/shared-types";
import agentsFr from "../../locales/fr/agents.json";
import { RunsTable } from "../runs-table.tsx";
import { useRunColumns } from "../run-columns.tsx";
import { RunTrigger } from "../run-trigger.tsx";
import i18n, { i18nReady } from "../../i18n.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { render } from "../../test/render.tsx";
import { makeRun, STARTED_AT } from "../../test/run-fixture.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import { formatDateField } from "../../lib/format-date.ts";

installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");

const STARTED_AT_LABEL = formatDateField(STARTED_AT);
const agentName = () => "Rapport trimestriel";
const agentIdentity = () => ({ icon: "lucide:chart-bar", color: "blue" });

/**
 * The column set is a hook — the toolbar's column menu and the table have
 * to name the same columns — so the suite goes through a component that holds
 * it, exactly as a screen does.
 */
function Harness({
  runs,
  oneAgent,
  ...props
}: {
  runs: EnrichedRun[];
  oneAgent?: boolean;
} & Omit<Parameters<typeof RunsTable>[0], "runs" | "columns" | "agentName" | "empty">) {
  const columns = useRunColumns({ agentName, agentIdentity, oneAgent });
  return <RunsTable runs={runs} columns={columns} agentName={agentName} empty={null} {...props} />;
}

function table(runs = [makeRun()], props = {}, grants = ["agents:read", "runs:read"]) {
  return renderInSpace(<Harness runs={runs} {...props} />, {
    spanning: false,
    queryClient: memberSpaceClient([testSpace("spc_a", grants)]),
    rest: "runs",
  });
}

describe("the runs column set", () => {
  const html = table();

  it("heads every column of the set", () => {
    // Read off the bundle rather than retyped: a column added without a head,
    // or a head left untranslated, fails here.
    const heads = Object.entries(agentsFr)
      .filter(([key]) => key.startsWith("runs.column."))
      .map(([, label]) => label);
    for (const head of heads) expect(html).toContain(head);
  });

  it("renders the run's facts in their columns", () => {
    expect(html).toContain(`#42 · ${STARTED_AT_LABEL}`); // under the agent, in « Run »
    expect(html).toContain("Rapport trimestriel");
    expect(html).toContain("Alice"); // trigger
    expect(html).toContain("4,2\u202fs"); // duration, at the end of « Run »
  });

  it("draws the agent's tile before its name", () => {
    // The tile wears the agent's chosen colour.
    expect(html).toContain("bg-identity-blue-tile");
  });

  it("leads to the run, under a name that says which run", () => {
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1"');
    // Not just the agent: a row has to be identifiable out of context.
    expect(html).toContain('aria-label="Run #42 (Rapport trimestriel)"');
  });

  it("holds which run, how it ended, its timing, its cost and its launch — not its outcome", () => {
    // The outcome (error, output, files) lives on the run's own page: a list
    // cell can only truncate it.
    function Probe() {
      return useRunColumns({ agentName, agentIdentity })
        .map((column) => column.id)
        .join(",");
    }
    expect(render(<Probe />)).toBe("status,run,cost,trigger");
  });
});

describe("the trigger column", () => {
  it("says a run launched by another run was, beside the person it runs as", () => {
    const trigger = (over: Partial<EnrichedRun>) =>
      table([makeRun(over)]).match(/<td[^>]*data-column="trigger"[^>]*>[\s\S]*?<\/td>/)![0];
    const child = trigger({ origin_run_id: "run_p", root_run_id: "run_p" });
    expect(child).toContain("lucide-git-branch");
    expect(child).toContain('title="Run parent · Alice"');
    expect(child.replace(/<[^>]*>/g, "")).toBe("Alice · Run parent");
    expect(trigger({ origin_run_id: "run_p", user_name: null })).toContain("Run parent");
    expect(trigger({})).not.toContain("lucide-git-branch");
  });

  const ORIGIN: RelatedRun = {
    id: "run_p",
    runNumber: 42,
    status: "success",
    spaceId: "spc_a",
    packageId: "@acme/watch",
    agent_name: "Veille concurrentielle",
    package_ephemeral: false,
  };
  const launchedBy = (origin: Partial<RelatedRun>, grants?: string[]) => {
    const child = makeRun({ origin_run_id: "run_p", origin_run: { ...ORIGIN, ...origin } });
    const html = renderInSpace(
      <RunTrigger run={child} agentName={(run) => run.agent_name ?? "?"} />,
      {
        spanning: false,
        queryClient: memberSpaceClient([
          testSpace("spc_a", grants ?? ["agents:read", "runs:read"]),
        ]),
        rest: "runs",
      },
    );
    return { html, text: html.replace(/<[^>]*>/g, "") };
  };

  it("names the run that launched it and links there, the person still said", () => {
    const { html, text } = launchedBy({});
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/watch/runs/run_p"');
    expect(html).toContain('title="Run parent · Veille concurrentielle #42 · Alice"');
    expect(text).toBe("Veille concurrentielle #42 · Run parent · Alice");
  });

  it("names an inline parent alone: its number is always 1", () => {
    expect(launchedBy({ package_ephemeral: true, runNumber: 1 }).text).toBe(
      "Veille concurrentielle · Run parent · Alice",
    );
  });

  it("names it without a link where its page does not open", () => {
    expect(launchedBy({}, []).html).not.toContain("<a ");
    expect(launchedBy({ packageId: null }).html).not.toContain("<a ");
  });

  it("says the kind of launch when nothing names who made it", () => {
    const html = table([makeRun({ user_name: null, apiKeyId: "key_1" })]);
    expect(html).toContain("API");
  });

  it("is a dash, not a blank, when nothing is recorded", () => {
    const html = table([makeRun({ user_name: null })]);
    expect(html).not.toContain("Alice");
    expect(html).toContain("text-muted-foreground/50");
  });
});

describe("the status column", () => {
  const html = table([makeRun({ status: "failed", unread: true })]);
  const cell = html.match(/<td[^>]*data-column="status"[^>]*>[\s\S]*?<\/td>/)?.[0] ?? "";

  it("draws no head: the icon says what it is", () => {
    expect(html).toMatch(/<th[^>]*data-column="status"[^>]*>\s*<span class="sr-only">/);
  });

  it("is the icon's width, whatever the table's", () => {
    expect(html).toMatch(/<th[^>]*data-column="status"[^>]*style="width:40px;left:0/);
  });

  it("draws the icon alone, its word for screen readers, the unread dot on its corner", () => {
    expect(cell).toContain("text-destructive");
    expect(cell).toContain('<span class="sr-only">échoué</span>');
    expect(cell.replace(/<[^>]*>/g, "")).toBe("échoué");
    expect(cell).toContain("bg-destructive absolute");
  });

  it("takes no tab stop: a click on the icon opens the run", () => {
    expect(cell).not.toMatch(/tabindex="0"|role="button"|<button/);
  });
});

describe("the row's link", () => {
  it("sits on « Run », though the status comes first", () => {
    const html = table();
    expect(html).toMatch(
      /<a aria-label="Run #42 \(Rapport trimestriel\)"[^>]*>\s*<span[^>]*>[\s\S]*?Rapport trimestriel/,
    );
    const status = html.match(/<td[^>]*data-column="status"[^>]*>[\s\S]*?<\/td>/)?.[0] ?? "";
    expect(status).not.toContain('aria-label="Run #42');
  });
});

it("stays static where the run's page does not open for the reader", () => {
  expect(table([makeRun()], {}, [])).not.toContain("<a ");
});

describe("inside one agent", () => {
  const html = table([makeRun()], { oneAgent: true });

  it("leads « Run » with the number, without repeating the agent", () => {
    expect(html).toContain(">#42<");
    expect(html).not.toContain(">Rapport trimestriel<");
    expect(html).not.toContain("bg-identity-");
  });

  it("still names the row's link after the agent", () => {
    expect(html).toContain('aria-label="Run #42 (Rapport trimestriel)"');
  });
});

describe("a run whose agent was deleted", () => {
  const html = table([makeRun({ packageId: null, package_ephemeral: false })]);

  it("stays static — its agent page would 404", () => {
    expect(html).not.toContain("<a ");
  });

  it("says why, where the missing link is", () => {
    expect(html).toContain(agentsFr["runs.deletedAgentBadge"]);
  });
});
