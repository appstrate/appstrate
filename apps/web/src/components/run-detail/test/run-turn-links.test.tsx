// SPDX-License-Identifier: Apache-2.0

/** A run's page in its conversation: the run it continues, and the ones that continue it. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installSpaStorage } from "../../../test/fake-storage.ts";

installSpaStorage({ location: { pathname: "/", origin: "http://localhost" } });

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { NextTurnLinks } = await import("../next-turn-links.tsx");
const { PreviousTurnLine } = await import("../../previous-turn-line.tsx");
const { continuing, makeRun } = await import("../../../test/run-fixture.ts");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const run = (over: Partial<EnrichedRun> = {}) =>
  makeRun({
    id: "run_2",
    runNumber: 42,
    spaceId: "spc_a",
    runOrigin: "platform",
    previous_response_id: null,
    conversation_id: null,
    ...over,
  });
const turn = run(continuing({ id: "run_1" }));
const opening = run({ id: "run_1", runNumber: 41 });

const client = () => memberSpaceClient([testSpace("spc_a", ["runs:read", "agents:read"])]);
const draw = (node: React.ReactElement, queryClient: QueryClient) =>
  renderInSpace(node, { queryClient, spanning: false, rest: "runs" });
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
/** The one query on `path`, and whether it reads. */
function queryOn(queryClient: QueryClient, path: string) {
  const query = queryClient
    .getQueryCache()
    .getAll()
    .find(({ queryKey }) => queryKey[1] === path)!;
  const { enabled } = query.options as { enabled?: unknown };
  return { queryKey: query.queryKey, reads: enabled !== false };
}

describe("PreviousTurnLine, in the head of a run's page", () => {
  const link = (shown: EnrichedRun) => draw(<PreviousTurnLine run={shown} />, client());

  it("links that run by its number", () => {
    const html = link(turn);
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1"');
    expect(textOf(html)).toBe("Poursuit le run #41");
  });

  it("draws nothing for a run that continues none", () => {
    expect(link(run())).toBe("");
  });

  it("says in words that the run was deleted, even one still named", () => {
    // The event of its deletion patches the page's run, whose `previous_run` was read before.
    for (const previous_run of [null, turn.previous_run]) {
      const html = link({ ...turn, previous_response_id: null, previous_run });
      expect(textOf(html)).toBe("Poursuit un run supprimé");
      expect(html).not.toContain("<a ");
    }
  });

  it("leads nowhere for a run the reader may not read", () => {
    const html = link({ ...turn, previous_run: null });
    expect(textOf(html)).toBe("Poursuit un autre run");
    expect(html).not.toContain("<a ");
  });
});

describe("NextTurnLinks", () => {
  const PATH = "/api/orgs/{orgId}/runs";
  const links = (queryClient: QueryClient, shown = opening) =>
    draw(<NextTurnLinks run={shown} />, queryClient);
  /** The page once the list answered `rows`, the newest of `total`. */
  function answered(rows: EnrichedRun[], total = rows.length) {
    const queryClient = client();
    links(queryClient);
    queryClient.setQueryData(queryOn(queryClient, PATH).queryKey, {
      object: "list",
      data: rows,
      total,
      hasMore: total > rows.length,
    });
    return links(queryClient);
  }

  it("asks for the runs that continue this one, holding no place for them", () => {
    const queryClient = client();
    expect(links(queryClient)).toBe("");
    const { queryKey, reads } = queryOn(queryClient, PATH);
    expect(reads).toBe(true);
    expect(queryKey[2]).toMatchObject({
      params: { path: { orgId: "org_1" }, query: { previous_response_id: "run_1" } },
    });
  });

  it("asks nothing for a run nothing can continue: still going, or run elsewhere", () => {
    for (const over of [{ status: "running" }, { runOrigin: "remote" }] as Partial<EnrichedRun>[]) {
      const queryClient = client();
      links(queryClient, run(over));
      expect(queryOn(queryClient, PATH).reads).toBe(false);
    }
  });

  it("links the one that continues it", () => {
    const html = answered([turn]);
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2"');
    expect(textOf(html)).toBe("Poursuivi par le run #42");
  });

  it("links an inline run without its number, which is always the first", () => {
    const html = answered([{ ...turn, runNumber: 1, package_ephemeral: true }]);
    expect(html).toContain('/runs/run_2"');
    expect(textOf(html)).toBe("Poursuivi par un autre run");
  });

  it("links each when it was continued more than once, and counts the ones it leaves out", () => {
    const rows = [run({ id: "run_4", runNumber: 44 }), run({ id: "run_3", runNumber: 43 }), turn];
    const html = answered(rows, 5);
    for (const { id } of rows) expect(html).toContain(`/runs/${id}"`);
    expect(textOf(html)).toBe(
      "Poursuivi par le run #44 Poursuivi par le run #43 Poursuivi par le run #42 et 2 autres",
    );
    expect(textOf(answered(rows))).not.toContain("autre");
  });

  it("draws nothing for a run none continues", () => {
    expect(answered([])).toBe("");
  });
});
