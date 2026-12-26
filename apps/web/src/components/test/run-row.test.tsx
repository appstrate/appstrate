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
    const id = html.match(/<a [^>]*aria-describedby="([^"]*)"/)![1];
    expect(html.slice(html.indexOf(`id="${id}"`))).toContain("succès");
  });

  it("opens the thread of an agent made to be talked to, counting its messages alone", () => {
    const over = {
      ...continuing(),
      message_field: "message",
      sub_runs: makeSubRuns(),
    };
    const html = drawn({ ...over, conversation: makeConversation({ total: 3 }) });
    expect(hrefs(html)).toEqual(["/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1#journal"]);
    expect(html).toContain("3 messages<");
    expect(html).not.toContain("sous-run");
    const alone = drawn({ ...over, conversation: makeConversation({ total: 1 }) });
    expect(hrefs(alone)).toEqual(hrefs(html));
    expect(alone).not.toContain("1 message");
  });

  it("opens the thread of a run that waits for an answer, and of no other task", () => {
    const at = (over: Parameters<typeof makeRun>[0]) => hrefs(drawn(over))[0]!.split("#")[1];
    const conversation = makeConversation({ total: 2 });
    expect(at({ status: "input_required", conversation })).toBe("journal");
    expect(at({ status: "input_required", answered: true, conversation })).toBeUndefined();
    expect(at({ conversation })).toBeUndefined();
    expect(drawn({ conversation })).toContain("2 runs<");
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
