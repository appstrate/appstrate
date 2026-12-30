// SPDX-License-Identifier: Apache-2.0

/** A run row in a list spanning spaces (the dashboard, the chat panel) names its run's space. */

import { describe, expect, it } from "bun:test";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import { continuing, makeRun, makeSubRuns } from "../../test/run-fixture.ts";
import i18n, { i18nReady } from "../../i18n.ts";
import { RunRow } from "../run-row.tsx";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

await i18nReady;
await i18n.changeLanguage("fr");

function row(spanning: boolean): string {
  const queryClient = memberSpaceClient([testSpace("spc_studio", [], "Studio")]);
  return renderInSpace(
    <RunRow
      run={makeRun({ packageId: "@acme/reporter", spaceId: "spc_studio" })}
      agentName="Reporter"
      spanning={spanning}
    />,
    { spanning: false, queryClient },
  );
}

describe("RunRow", () => {
  it("names the run's space in a list spanning spaces", () => {
    expect(row(true)).toContain("Studio");
  });

  it("names none in a list of the working space", () => {
    expect(row(false)).not.toContain("Studio");
  });
});

describe("RunRow — where it leads", () => {
  const drawn = (over: Parameters<typeof makeRun>[0]) =>
    renderInSpace(<RunRow run={makeRun({ spaceId: "spc_a", ...over })} agentName="Reporter" />, {
      spanning: false,
      queryClient: memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]),
    });
  /** The links a reader meets: the one that covers the row is hidden. */
  const hrefs = (html: string) =>
    [...html.matchAll(/<a [^>]*>/g)].flatMap(([link]) =>
      link.includes("aria-hidden") ? [] : link.match(/href="([^"]*)"/)![1],
    );
  const DOT = "bg-destructive";
  const PAGE = "/o/acme/s/spc_a/agents/@acme/reporter/runs/";

  it("opens the run", () => {
    const html = drawn({ sub_runs: makeSubRuns() });
    expect(hrefs(html)).toEqual([`${PAGE}run_1`]);
    expect(html).toContain("1 sous-run<");
  });

  it("shows its status as the icon alone", () => {
    const words = drawn({ status: "failed" }).match(/<span[^>]*>échoué<\/span>/g);
    expect(words).toEqual(['<span class="sr-only">échoué</span>']);
  });

  it("of a reply, counts the runs below it, and leads to the run it continues too", () => {
    const html = drawn({ ...continuing(), message_field: "message", sub_runs: makeSubRuns() });
    expect(hrefs(html)).toEqual([`${PAGE}run_1`, `${PAGE}run_0`]);
    expect(html).toContain("1 sous-run<");
  });

  it("is unread when its run is", () => {
    expect(drawn({ unread: true })).toContain(DOT);
    expect(drawn({ unread: false })).not.toContain(DOT);
  });
});

describe("RunRow — degraded badge", () => {
  function rowWith(metadata: unknown): string {
    return renderInSpace(
      <RunRow run={makeRun({ packageId: "@acme/reporter", metadata })} agentName="Reporter" />,
      { spanning: false, queryClient: memberSpaceClient([]) },
    );
  }

  it("flags a run that lost a tool", () => {
    const label = i18n.t("agents:run.degraded.badge");
    expect(
      rowWith({
        unavailable_tools: [{ integration_id: "@acme/gmail", name: "x", reason: "hidden_tools" }],
      }),
    ).toContain(label);
  });

  it("flags nothing for a clean run", () => {
    const label = i18n.t("agents:run.degraded.badge");
    expect(rowWith({})).not.toContain(label);
  });
});
