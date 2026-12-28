// SPDX-License-Identifier: Apache-2.0

/** A run row in a list spanning spaces (the dashboard, the chat panel) names its run's space. */

import { describe, expect, it } from "bun:test";
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import { continuing, makeConversation, makeRun, makeSubRuns } from "../../test/run-fixture.ts";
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
  const hrefs = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"/g)].map(([, to]) => to);
  const DOT = "bg-destructive";

  it("opens the run, whose status its link still tells", () => {
    const html = drawn({ sub_runs: makeSubRuns() });
    expect(hrefs(html)).toEqual(["/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1"]);
    expect(html).toContain("1 sous-run<");
    // In the link and over its cover: its word shows on hover, a click on it opens the run.
    const link = html.match(/<a [^>]*>[\s\S]*?<\/a>/)![0];
    expect(link).toMatch(
      /<span class="relative z-10[^"]*">.*<span class="sr-only">succès<\/span>/s,
    );
  });

  it("shows its status as the icon alone", () => {
    const words = drawn({ status: "failed" }).match(/<span[^>]*>échoué<\/span>/g);
    expect(words).toEqual(['<span class="sr-only">échoué</span>']);
  });

  it("opens the thread of an agent made to be talked to, counting its runs and no sub-run", () => {
    const over = {
      ...continuing(),
      message_field: "message",
      sub_runs: makeSubRuns(),
    };
    const html = drawn({ ...over, conversation: makeConversation({ total: 3 }) });
    expect(hrefs(html)).toEqual(["/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1#journal"]);
    expect(html).toContain("3 runs<");
    expect(html).not.toContain("sous-run");
    const alone = drawn({ ...over, conversation: makeConversation({ total: 1 }) });
    expect(hrefs(alone)).toEqual(hrefs(html));
    expect(alone).not.toContain("1 run<");
  });

  it("opens the thread of a run that waits for an answer, and of no other task", () => {
    const at = (over: Parameters<typeof makeRun>[0]) => hrefs(drawn(over))[0]!.split("#")[1];
    const conversation = makeConversation({ total: 2 });
    expect(at({ status: "input_required", conversation })).toBe("journal");
    expect(at({ status: "input_required", answered: true, conversation })).toBeUndefined();
    expect(at({ conversation })).toBeUndefined();
  });

  it("is unread as long as one of the messages is", () => {
    const conversation = (unread: boolean) => makeConversation({ unread });
    expect(drawn({ unread: false, conversation: conversation(true) })).toContain(DOT);
    expect(drawn({ unread: true, conversation: null })).toContain(DOT);
    expect(drawn({ unread: false, conversation: conversation(false) })).not.toContain(DOT);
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
