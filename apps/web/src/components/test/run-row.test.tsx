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

describe("RunRow — a run that continues another", () => {
  const PAGE = "/o/acme/s/spc_a/agents/@acme/reporter/runs";
  const drawn = (over: Parameters<typeof makeRun>[0]) =>
    renderInSpace(
      <RunRow
        run={makeRun({ packageId: "@acme/reporter", spaceId: "spc_a", ...over })}
        agentName="Reporter"
      />,
      {
        spanning: false,
        queryClient: memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]),
      },
    );
  const links = (html: string) =>
    (html.match(/<a .*?<\/a>/gs) ?? []).map((link) => ({
      href: link.match(/href="([^"]*)"/)![1],
      nested: link.lastIndexOf("<a ") > 0,
      text: link
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    }));

  it("leads to that run beside its own link, which the row stays", () => {
    const html = drawn(continuing());
    const [own, previous, ...rest] = links(html);
    expect(rest).toEqual([]);
    expect(own).toMatchObject({ href: `${PAGE}/run_1`, nested: false });
    expect(own!.text).toStartWith("Reporter");
    expect(previous).toEqual({
      href: `${PAGE}/run_0`,
      nested: false,
      text: "Reporter #42 Poursuit le run #41",
    });
  });

  it("says that the run was deleted, and nothing for a run that continues none", () => {
    expect(drawn({ conversation_id: "run_0" })).toContain("Poursuit un run supprimé");
    const html = drawn({});
    expect(html).not.toContain("Poursuit");
    expect(links(html)).toHaveLength(1);
  });

  it("still tells how the run ended with its link", () => {
    const html = drawn({});
    const id = html.match(/<a [^>]*aria-describedby="([^"]*)"/)![1];
    expect(html.slice(html.indexOf(`id="${id}"`))).toContain("succès");
  });
});

describe("RunRow — a line that stands for a conversation", () => {
  const drawn = (over: Parameters<typeof makeRun>[0]) =>
    renderInSpace(<RunRow run={makeRun(over)} agentName="Reporter" />, {
      spanning: false,
      queryClient: memberSpaceClient([]),
    });
  const DOT = "bg-destructive";

  it("counts the messages instead of naming the run before, beside the sub-runs", () => {
    const html = drawn({
      ...continuing(),
      sub_runs: makeSubRuns(),
      conversation: makeConversation({ total: 3 }),
    });
    expect(html).not.toContain("Poursuit");
    expect(html.indexOf("1 sous-run<")).toBeGreaterThan(-1);
    expect(html.indexOf("3 messages<")).toBeGreaterThan(html.indexOf("1 sous-run<"));
  });

  it("names the run before while the reader reads one message only", () => {
    const conversation = makeConversation({ total: 1 });
    const html = drawn({ ...continuing({ packageId: null }), conversation });
    expect(html).toContain("Poursuit le run #41");
    expect(html).not.toContain("1 message");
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
