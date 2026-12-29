// SPDX-License-Identifier: Apache-2.0

/** A call open over « Appels »: its facts, its action read from the run, the way to that run. */

import { describe, expect, it, spyOn } from "bun:test";
import { act, useState, type ComponentProps } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { IntegrationCall } from "../../../hooks/use-integration-usage.ts";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { API_CALL, CALL } from "../../../test/integration-call-fixture.ts";
import { findElement } from "../../../test/testid-walker.tsx";

const container = installPlainDocument();
installSpaStorage();

const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { client } = await import("../../../api/client.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { inAcme } = await import("../../../test/mount-node.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { DetailSheet } = await import("../../detail-sheet.tsx");
const { CallPanel, CallPanelBody, RunLink } = await import("../call-panel.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat"]);

const { mount, spies } = inAcme(container);

const READS = ["integrations:read", "integrations:configure", "agents:read", "runs:read"];
const RUN = "/o/acme/s/spc_a/agents/@acme/triage/runs/run_1";
const GONE = "Les arguments et la réponse ne sont pas lisibles";
const SEVERAL = "Plusieurs actions de ce run peuvent avoir envoyé cet appel";
const NOT_RECORDED = "Les arguments et la réponse ne sont pas enregistrés avec cet appel.";

/** One assistant message asking for two actions, and the answer to each. */
const ENTRIES: PublicTranscriptEntry[] = [
  {
    id: "12",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [
      { type: "tool_call", id: "call_0", name: "crm__get_me", arguments: { other: "autre" } },
      { type: "tool_call", id: "call_1", name: "crm__list_deals", arguments: { stage: "gagné" } },
    ],
  },
  {
    id: "13",
    turn_id: "trn_1",
    kind: "message",
    role: "tool",
    parts: [
      {
        type: "tool_call_response",
        id: "call_1",
        response: { deals: "42 affaires" },
        is_error: false,
      },
    ],
  },
];

function open(
  call: IntegrationCall,
  {
    entries,
    hasMore = false,
    error,
    grants = READS,
  }: {
    entries?: PublicTranscriptEntry[];
    hasMore?: boolean;
    error?: Error;
    grants?: string[];
  } = {},
) {
  const node = (
    <>
      <CallPanelBody call={call} />
      <RunLink call={call} />
    </>
  );
  const client = () => memberSpaceClient([testSpace("spc_a", grants), testSpace("spc_b", grants)]);
  const probe = client();
  renderInSpace(node, { spanning: false, queryClient: probe });
  const reads = probe
    .getQueryCache()
    .getAll()
    .filter((read) => read.queryKey[1] === "/api/runs/{id}/transcript")
    .filter((read) => (read.options as { enabled?: boolean }).enabled !== false);
  const queryClient = client();
  queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
  for (const { queryKey } of reads) {
    if (entries) queryClient.setQueryData(queryKey, { object: "list", data: entries, hasMore });
    if (error)
      queryClient
        .getQueryCache()
        .build(queryClient, { queryKey, retry: false })
        .setState({ status: "error", error, errorUpdateCount: 1 });
  }
  return {
    html: renderInSpace(node, { spanning: false, queryClient }).replace(/[\u00a0\u202f]/g, " "),
    asked: reads.map((read) => (read.queryKey[2] as { params: unknown }).params),
  };
}

const refusal = (status: number) => new ApiError("some_code", "boom", status);

describe("the panel", () => {
  /** The sheet drawn at `?call=7`: `read` is the call's own read, `undefined` while it runs. */
  const sheet = (rows: IntegrationCall[], read?: IntegrationCall[] | Error) => {
    let props: ComponentProps<typeof DetailSheet> | undefined;
    const Probe = () => {
      const tree = CallPanel({ packageId: "@acme/crm", rows });
      props = findElement<ComponentProps<typeof DetailSheet>>(
        tree,
        (el) => el.type === DetailSheet,
      )?.props;
      return tree;
    };
    const queryClient = memberSpaceClient([testSpace("spc_a", READS)]);
    queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
    const draw = () =>
      renderInSpace(<Probe />, { spanning: false, queryClient, search: "?view=calls&call=7" });
    draw();
    for (const cached of queryClient.getQueryCache().getAll()) {
      if (!read || cached.queryKey[1] !== "/api/integrations/calls") continue;
      if (read instanceof Error)
        cached.setState({ status: "error", error: read, errorUpdateCount: 1 });
      else
        queryClient.setQueryData(cached.queryKey, { object: "list", data: read, hasMore: false });
    }
    draw();
    return { open: props?.open, title: props?.title };
  };

  it("opens on the row at once, and on a call the loaded pages do not hold", () => {
    const opened = { open: true, title: "list_deals" };
    expect(sheet([CALL])).toEqual(opened);
    expect(sheet([], [CALL])).toEqual(opened);
    expect(sheet([], [API_CALL]).title).toBe("GET crm.acme.test");
  });

  it("stays shut while the call is read, and for one the journal no longer holds", () => {
    expect(sheet([]).open).toBe(false);
    // The next older call answers in its place.
    expect(sheet([], [{ ...CALL, id: 6 }]).open).toBe(false);
  });

  it("opens on the error of a call it could not read, unless its row is loaded", () => {
    expect(sheet([], refusal(500))).toEqual({ open: true, title: "Détail de l’appel" });
    expect(sheet([CALL], refusal(500)).title).toBe("list_deals");
  });
});

describe("a call of a run", () => {
  it("shows its facts, then what the agent asked and got", () => {
    const { html, asked } = open(CALL, { entries: ENTRIES });
    const order = ["Réussi", "Triage", "list_deals", "Compte ventes", "POST crm.acme.test"];
    const sections = ["Entrée", "gagné", "Sortie", "42 affaires"];
    const at = [...order, ...sections].map((text) => html.indexOf(text));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(html).not.toContain("Espace");
    expect(asked).toEqual([
      {
        path: { id: "run_1" },
        query: { tool_call_id: "call_1" },
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_a" },
      },
    ]);
  });

  it("opens the one action of the message it was made for, and links to it", () => {
    const { html } = open(CALL, { entries: ENTRIES });
    expect(html).not.toContain("autre");
    expect(html).toContain(`href="${RUN}?entry=12%3A1#trace"`);
    expect(html).toContain("Voir dans le run");
  });

  it("is told from the others of its id by its integration and its tool, else is not guessed", () => {
    const asked = (id: string, name: string, stage: string): PublicTranscriptEntry => ({
      ...{ id, turn_id: "trn_1", kind: "message", role: "assistant" },
      parts: [{ type: "tool_call", id: "call_1", name, arguments: { stage } }],
    });
    const entries = [
      asked("20", "acme_crm__list_deals", "premier"),
      asked("21", "other_crm__list_deals", "second"),
      asked("22", "acme_crm__get_me", "autre"),
    ];
    const { html } = open(CALL, { entries });
    expect(html).toContain("premier");
    expect(html).not.toMatch(/second|autre/);
    expect(html).toContain(`href="${RUN}?entry=20%3A0#trace"`);
    for (const { html } of [
      open(CALL, { entries: [...entries, asked("23", "acme_crm__list_deals", "dernier")] }),
      // The plain request of an action names no tool.
      open({ ...CALL, tool_name: null }, { entries }),
      open({ ...CALL, tool_name: "gone" }, { entries }),
    ]) {
      expect(html).toContain(SEVERAL);
      expect(html).toContain("Compte ventes");
      expect(html).not.toMatch(/premier|second|autre|dernier/);
      expect(html).toContain(`href="${RUN}"`);
    }
  });

  it("is not told on a page that leaves out others of its id", () => {
    const { html } = open(CALL, { entries: ENTRIES, hasMore: true });
    expect(html).toContain(SEVERAL);
    expect(html).not.toContain("gagné");
  });

  it("leads to an inline run's page, which no agent names", () => {
    const { html } = open(
      { ...CALL, origin: "inline_run", agent_package_id: "@inline/r-1", agent_name: null },
      { entries: ENTRIES },
    );
    expect(html).toContain("Run inline");
    expect(html).toContain('href="/o/acme/s/spc_a/agents/@inline/r-1/runs/run_1?entry=12');
  });

  it("asks in the call's own space", () => {
    const { asked } = open({ ...CALL, spaceId: "spc_b" });
    expect(asked).toMatchObject([{ header: { "X-Space-Id": "spc_b" } }]);
  });

  it("keeps its facts over the rows on their way", () => {
    const { html } = open(CALL);
    expect(html.indexOf("Compte ventes")).toBeLessThan(html.indexOf('aria-busy="true"'));
    expect(html).toContain(`href="${RUN}"`);
  });

  it("does not say interrupted of an action whose answer is not stored yet", () => {
    const { html } = open(CALL, { entries: ENTRIES.slice(0, 1) });
    expect(html).toContain("gagné");
    expect(html).not.toContain("interrompu");
  });
});

describe("two calls of a run that goes on, their actions under one id", () => {
  it("are each read as they open, in one request, never one's answer for the other", async () => {
    const step = (id: string, stage: string): PublicTranscriptEntry => ({
      ...{ id, turn_id: "trn_1", kind: "message", role: "assistant" },
      parts: [
        { type: "tool_call", id: "call_1", name: "acme_crm__list_deals", arguments: { stage } },
      ],
    });
    const stored = [step("20", "premier")];
    let answers = Promise.resolve();
    const get = spyOn(client, "GET").mockImplementation((async () => {
      const data = [...stored];
      await answers;
      return { data: { object: "list", data, hasMore: false }, response: new Response() };
    }) as never);
    spies.push(get);
    let turnTo: (call: IntegrationCall) => void;
    function Panel() {
      const [call, setCall] = useState(CALL);
      turnTo = setCall;
      return (
        <>
          <CallPanelBody call={call} />
          <RunLink call={call} />
        </>
      );
    }
    const reads = () =>
      (get.mock.calls as unknown as [string][]).filter(
        ([path]) => path === "/api/runs/{id}/transcript",
      ).length;
    const panel = await mount(<Panel />, [testSpace("spc_a", READS)]);
    expect(panel.text()).toContain("premier");
    expect(reads()).toBe(1);

    stored.push(step("22", "second"));
    const { promise, resolve } = Promise.withResolvers<void>();
    answers = promise;
    await act(async () => turnTo({ ...CALL, id: 8 }));
    expect(panel.text()).not.toContain("premier");
    expect(reads()).toBe(2);
    resolve();
    await panel.settle();
    expect(panel.text()).toContain(SEVERAL);
    expect(reads()).toBe(2);
  });
});

describe("an action the reader cannot read", () => {
  it("is one sentence under the facts, for a run refused, gone, or an action it no longer holds", () => {
    for (const answer of [
      { error: refusal(404) },
      { error: refusal(403) },
      { entries: [] },
      { grants: READS.filter((grant) => grant !== "runs:read") },
    ]) {
      const { html } = open(CALL, answer);
      expect(html).toContain("Compte ventes");
      expect(html).toContain(GONE);
      expect(html).not.toContain("aria-busy");
      expect(html).not.toContain("Entrée");
      expect(html).not.toContain(i18n.t("common:error.generic"));
    }
    const { asked } = open(CALL, { grants: ["integrations:configure"] });
    expect(asked).toEqual([]);
  });

  it("is an error when the read itself failed", () => {
    for (const error of [refusal(500), new TypeError("network")]) {
      const { html } = open(CALL, { error });
      expect(html).toContain("Compte ventes");
      expect(html).not.toContain(GONE);
      expect(html).not.toContain("aria-busy");
      expect(html).toContain(i18n.t("common:error.generic"));
    }
  });
});

describe("a call with no known action", () => {
  it("shows its facts and says so, asking and leading nowhere without a run", () => {
    const { html, asked } = open(API_CALL);
    expect(html).toContain(">API ou client MCP<");
    expect(html).toContain(">Marie<");
    expect(html).toContain("GET crm.acme.test");
    expect(html).not.toContain("Outil");
    expect(asked).toEqual([]);
    expect(html).toContain(NOT_RECORDED);
    expect(html).not.toContain("aria-busy");
    expect(html).not.toContain("<a ");
  });

  it("leads to its run's page, when it has one", () => {
    const { html, asked } = open({ ...CALL, tool_call_id: null });
    expect(asked).toEqual([]);
    expect(html).toContain(NOT_RECORDED);
    expect(html).toContain(`href="${RUN}"`);
  });
});
