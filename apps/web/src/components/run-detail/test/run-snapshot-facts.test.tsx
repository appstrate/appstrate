// SPDX-License-Identifier: Apache-2.0

/**
 * The overview's facts about a run: which definition it executed, the schedule
 * that fired it, its id, its token usage, its context occupancy, and an inline
 * run whose details compaction cleared.
 */

import { describe, it, expect } from "bun:test";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ModelErrorReason } from "@appstrate/core/model-error";
import { CANCELLED_BY_USER } from "@appstrate/core/run-status";
import agentsFr from "../../../locales/fr/agents.json";
import i18n, { i18nReady } from "../../../i18n.ts";
import type { RunTurnRow } from "../../../lib/run-transcript-facts.ts";
import { render } from "../../../test/render.tsx";
import { makeRun, makeRunView } from "../../../test/run-fixture.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { RunSnapshotInspector } from "../run-snapshot-inspector.tsx";

installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces("chat");

const inspector = (
  run: EnrichedRun,
  turnRows: RunTurnRow[] = [],
  errorReason: ModelErrorReason | null = null,
) => (
  <RunSnapshotInspector
    view={makeRunView(run, { turnRows, errorReason })}
    turnsDetail={{ open: false, onOpen: () => {}, onClose: () => {} }}
    onSelectTab={() => {}}
    onOpenFile={() => {}}
  />
);

const overview = (...of: Parameters<typeof inspector>): string =>
  render(inspector(...of), { initialEntries: ["/o/acme/s/spc_a/runs"] });

const published = (over: Partial<EnrichedRun> = {}) =>
  makeRun({ package_ephemeral: false, version_ref: "1.2.0", ...over });

describe("RunSnapshotInspector — the run's facts", () => {
  it("names the published version a draft run was edited from", () => {
    const html = overview(published({ version_ref: "draft", version_label: "1.2.0" }));
    expect(html).toContain(`${agentsFr["run.draft"]} (v1.2.0 ${agentsFr["run.versionModified"]})`);
  });

  it("links the schedule that fired the run", () => {
    const html = overview(published({ scheduleId: "sch_1", schedule_name: "Rapport du lundi" }));
    expect(html).toContain('href="/o/acme/s/spc_a/schedules/sch_1"');
    expect(html).toContain("Rapport du lundi");
  });

  describe("the agent it executed", () => {
    const executed = (over: Partial<EnrichedRun>, grants = ["runs:read", "agents:read"]) =>
      renderInSpace(inspector(published({ spaceId: "spc_a", agent_name: "veille", ...over })), {
        spanning: false,
        queryClient: memberSpaceClient([testSpace("spc_a", grants)]),
        rest: "runs",
      }).match(new RegExp(`${agentsFr["run.sourceAgent"]}</dt><dd[^>]*>(.*?)</dd>`))![1]!;

    it("leads to its page, on a sub-run too", () => {
      const html = executed({ root_run_id: "run_root" });
      expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter"');
      expect(html).toContain(">veille</a>");
    });

    it("leads nowhere when it is inline or deleted, which it says, or not the reader's to open", () => {
      const said = (...of: Parameters<typeof executed>) => {
        const html = executed(...of);
        expect(html).not.toContain("<a");
        return html
          .replace(/<[^>]*>/g, " ")
          .replace(/\s+/g, " ")
          .trim();
      };
      expect(said({ packageId: "@inline/x", package_ephemeral: true })).toBe(
        `veille ${agentsFr["runs.inlineBadge"]}`,
      );
      expect(said({ packageId: null })).toBe(`veille ${agentsFr["runs.deletedAgentBadge"]}`);
      expect(said({}, ["runs:read"])).toBe("veille");
    });
  });

  it("shows the run id", () => {
    const html = overview(published({ id: "run_abc" }));
    expect(html).toContain(agentsFr["run.infoRunId"]);
    expect(html).toContain("run_abc");
  });

  it("says the agent used an integration served without a connection, never that it ran without it", () => {
    const html = overview(
      published({
        integrations_unbound: [
          {
            integration_package_id: "@acme/browse",
            code: "integration_served_without_connection",
            source: null,
          },
        ],
      }),
    );
    expect(html).toContain(agentsFr["run.integrationServedWithoutConnection"]);
    expect(html).not.toContain(agentsFr["run.integrationUnbound"]);
  });

  it("says an inline run's details expired once compaction cleared them", () => {
    const html = overview(
      makeRun({ package_ephemeral: true, inline_prompt: null, inline_manifest: null }),
    );
    expect(html).toContain(agentsFr["runs.detailsExpired"]);
  });

  it("names the network ceiling the run's sandbox started under", () => {
    const open = overview(published({ sandbox_egress: "open" }));
    expect(open).toMatch(
      new RegExp(
        `${agentsFr["run.infoSandboxEgress"]}</dt><dd[^>]*>${agentsFr["run.sandboxEgress.open"]}</dd>`,
      ),
    );
    expect(open).not.toContain(agentsFr["run.sandboxEgress.closedHelp"]);

    const closed = overview(published({ sandbox_egress: "closed" }));
    expect(closed).toContain(agentsFr["run.sandboxEgress.closed"]);
    expect(closed).toContain(agentsFr["run.sandboxEgress.closedHelp"]);
  });

  it("says nothing about the network of a run without a sandbox", () => {
    const html = overview(published({ sandbox_egress: null }));
    expect(html).not.toContain(agentsFr["run.infoSandboxEgress"]);
  });

  it("tells a never-measured usage from a measured zero", () => {
    // `token_usage` is NULL on a run that failed before reaching the model:
    // that is "never measured", not a confident 0.
    const never = overview(published({ status: "failed", token_usage: null }));
    expect(never).not.toContain(agentsFr["run.usageInputTokens"]);
    expect(never).not.toContain(agentsFr["run.usageOutputTokens"]);

    const measured = overview(
      published({
        status: "success",
        token_usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      }),
    );
    for (const label of [agentsFr["run.usageInputTokens"], agentsFr["run.usageOutputTokens"]]) {
      expect(measured).toMatch(new RegExp(`${label}</dt><dd[^>]*>0</dd>`));
    }
  });

  it("reads the context occupancy off the turns", () => {
    const turn: RunTurnRow = {
      index: 0,
      contextTokens: 187_000,
      contextWindow: 200_000,
      inputTokens: 187_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const html = overview(published({ status: "success" }), [turn]);
    expect(html).toContain(agentsFr["run.usageContext"]);
    expect(html).toContain('role="progressbar"');
    // French compact notation puts a no-break space before the unit.
    expect(html).toContain("187\u00a0k / 200\u00a0k");
  });

  it("says the input is out of the role's reach only where the API withholds it", () => {
    const read = (run: EnrichedRun, permissions: string[], preset: string) =>
      renderInSpace(inspector(run), {
        spanning: false,
        queryClient: memberSpaceClient([
          {
            ...testSpace("spc_a", ["runs:read", ...permissions]),
            role: { preset_role: preset, name: preset },
          },
        ]),
      });
    const refused = "ne donne pas accès à toutes les valeurs d’entrée de ce run";
    const none = agentsFr["run.snapshotNoInput"];
    const bare = { spaceId: "spc_a", input: null, file_counts: { input: 0, output: 0 } };

    const runner = read(published(bare), [], "runner");
    expect(runner).toContain(refused);
    expect(runner).not.toContain(none);

    const viewer = read(published(bare), ["agents:read"], "viewer");
    expect(viewer).toContain(none);
    expect(viewer).not.toContain(refused);

    // An inline run's input is the caller's own: it is never withheld.
    const inline = read(makeRun({ ...bare, package_ephemeral: true }), [], "runner");
    expect(inline).toContain(none);
    expect(inline).not.toContain(refused);
  });

  it("says a child run was cancelled by its parent run, unless a member cancelled it", () => {
    const child = { status: "cancelled", root_run_id: "run_root" } as const;
    const byParent = overview(makeRun({ ...child, error: "Cancelled by its ancestor run run_x" }));
    expect(byParent).toContain(agentsFr["run.cancelledByParentRun"]);
    const byMember = render(<>{agentsFr["run.cancelledByUser"]}</>);
    expect(byParent).not.toContain(byMember);
    expect(overview(makeRun({ ...child, error: CANCELLED_BY_USER }))).toContain(byMember);
  });

  it("tells a runtime-version refusal from the journal instead of the provider's advice", () => {
    const run = makeRun({
      status: "failed",
      error: "400 Claude Code 2.1.280 does not support this model. Run 'claude update'",
      model_error: {
        category: "invalid_request",
        retryable: false,
        status: 400,
        message: "Run 'claude update', or update the Claude desktop app, then try again.",
      },
    });
    const withReason = overview(run, [], "runtime_version_too_old");
    expect(withReason).toContain(agentsFr["run.error.runtimeVersionTooOld"]);
    expect(withReason).not.toContain("claude update");
    // Without the journal's reason, the provider's sentence stays.
    expect(overview(run)).toContain("claude update");
  });
});
