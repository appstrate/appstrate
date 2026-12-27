// SPDX-License-Identifier: Apache-2.0

/**
 * The Conversation tab and the pages it opens: the assistant's calls, one of them, the reader's
 * access. Closed, their reads wait and nothing is drawn as an error or an empty list; open, each
 * stands on what the conversation holds.
 */

import { describe, expect, it } from "bun:test";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { ConversationToolCall } from "@appstrate/module-chat/conversation-tools";
import type { ShownCall } from "@appstrate/ui/transcript/tool-presentation";
import type { CallsFilter } from "./use-conversation-tools.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { failRead, renderInSpace, memberSpaceClient, testSpace } =
  await import("../../test/space-context.ts");
const { RUNS_SUMMARY_KEY, makeRun, makeRunsSummary, runsSummaryKey } =
  await import("../../test/run-fixture.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { formatDuration } = await import("../../lib/format-duration.ts");
const { assistantKey } = await import("../../hooks/use-assistant.ts");
const { entryLink } = await import("../../lib/run-trace.ts");
const { ACROSS_SPACES, agentsKeys } = await import("../../lib/query-keys.ts");
const { ConversationOverview } = await import("./conversation-overview.tsx");
const { AssistantCallsPage } = await import("./assistant-calls-page.tsx");
const { filterCalls } = await import("./use-conversation-tools.ts");
const { AssistantCallPage } = await import("./assistant-call-page.tsx");
const { ConversationAccessPage } = await import("./conversation-access-page.tsx");
const { publishLiveConversation, withdrawLiveConversation } =
  await import("@appstrate/module-chat/live-conversation");
const { createChatThread } = await import("@appstrate/module-chat/chat-thread");
const { conversationTools } = await import("@appstrate/module-chat/conversation-tools");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "settings", "agents"]);

const spaces = [testSpace("spc_a", ["chat:read", "runs:read", "files:read"])];
const noop = () => {};
const NAV = { back: { label: "Conversation", onClick: noop } };

/** A call of the conversation: its `tool_call` part and, once it answered, its response. */
interface StoredCall {
  call: Record<string, unknown>;
  response?: Record<string, unknown>;
}

interface StoredTurn {
  asked?: string;
  calls?: StoredCall[];
  /** Summaries made of the history before it answered. */
  summaries?: number;
  /** Its `turn_end`'s own data. */
  end?: Record<string, unknown>;
}

const step = (type: string, data: Record<string, unknown> = {}) => ({
  kind: "step",
  type,
  level: "info",
  data,
});
const message = (role: string, parts: unknown[]) => ({ kind: "message", role, parts });

/** The transcript of `turns`; `open`: the last one still runs. */
function entriesOf(turns: StoredTurn[], { open = false }: { open?: boolean } = {}) {
  return turns
    .flatMap(({ asked, calls = [], summaries = 0, end = {} }, i) => {
      const responses = calls.flatMap(({ response }) => (response ? [response] : []));
      return [
        message("user", [{ type: "text", content: asked ?? `question ${i + 1}` }]),
        ...Array.from({ length: summaries }, () => step("compaction")),
        message("assistant", [{ type: "text", content: "ok" }, ...calls.map(({ call }) => call)]),
        ...(responses.length > 0 ? [message("tool", responses)] : []),
        ...(open && i === turns.length - 1
          ? []
          : [step("turn_end", { finish_reason: "stop", ...end })]),
      ].map((entry) => ({ ...entry, turn_id: `trn_${i}` }));
    })
    .map((entry, i) => ({ ...entry, id: String(i + 1) })) as PublicTranscriptEntry[];
}

/** An action unless `lookup`, on Gmail with `integration`, answered unless `state` says otherwise. */
function toolPart(
  id: string,
  {
    lookup = false,
    state = "answered",
    durationMs,
    integration = false,
    name = "invoke_operation",
    args = { operation_id: id },
    response = { ok: true },
  }: {
    lookup?: boolean;
    state?: "answered" | "failed" | "unanswered";
    durationMs?: number;
    integration?: boolean;
    name?: string;
    args?: Record<string, unknown>;
    response?: unknown;
  } = {},
): StoredCall {
  const call = {
    type: "tool_call",
    id,
    name: integration ? "call_integration_tool" : name,
    arguments: args,
    ...(lookup ? { lookup: true } : {}),
  };
  if (state === "unanswered") return { call };
  const subject = { kind: "integration", id: "@acme/gmail", display_name: "Gmail" };
  return {
    call,
    response: {
      type: "tool_call_response",
      id,
      response: state === "failed" ? "boom" : response,
      is_error: state === "failed",
      ...(durationMs === undefined ? {} : { duration_ms: durationMs }),
      ...(integration ? { presentation: { call: "proxied_request", subject } } : {}),
    },
  };
}

const sessionPath = { params: { path: { id: "chs_1" } } };
const sessionKey: QueryKey = ["get", "/api/orgs/{orgId}/chat/sessions/{id}", sessionPath];
const integrationsKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
  { params: { path: { orgId: "org_1", id: "chs_1" } } },
];
function seedSession(client: QueryClient, over: Record<string, unknown> = {}) {
  client.setQueryData(sessionKey, {
    id: "chs_1",
    title: "Rapport",
    generating: false,
    active_runs: 0,
    unread: false,
    updatedAt: "2026-11-26T10:00:00.000Z",
    createdAt: "2026-11-26T09:00:00.000Z",
    spaceId: "spc_a",
    restricted: false,
    space_ids: ["spc_a"],
    usage: {},
    cost: null,
    cost_pricing_status: null,
    skills: { discovery: true, pins: [] },
    ...over,
  });
}

/** The member's client holding the conversation as the server stores it. */
function stored(turns: StoredTurn[], session: Record<string, unknown> = {}, held = spaces) {
  const client = memberSpaceClient(held);
  seedSession(client, session);
  client.setQueryData(
    ["get", "/api/orgs/{orgId}/chat/sessions/{id}/transcript", sessionPath],
    entriesOf(turns),
  );
  return client;
}

/** What the html says, its markup left out, on one line. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

/** A duration as `textOf` leaves it. */
const lasted = (ms: number) => textOf(formatDuration(ms));

const render = (
  node: React.ReactElement,
  queryClient: QueryClient = memberSpaceClient(spaces),
  { spanning = false }: { spanning?: boolean } = {},
) => renderInSpace(node, { queryClient, spanning });

/** The conversation as the open chat holds it, its last turn running, for the time of `body`. */
function withLive(turns: StoredTurn[], body: () => void) {
  const thread = createChatThread()({
    entries: entriesOf(turns, { open: true }),
    live: [],
    pending: [],
    running: true,
  });
  publishLiveConversation("chs_1", { messages: thread, running: true });
  try {
    body();
  } finally {
    withdrawLiveConversation("chs_1");
  }
}

const overview = (client?: QueryClient, id: string | null = "chs_1", active = true) =>
  render(<ConversationOverview conversationId={id} active={active} dispatch={noop} />, client);
const callsPage = (client?: QueryClient, active = true) =>
  render(
    <AssistantCallsPage conversationId="chs_1" active={active} nav={NAV} dispatch={noop} />,
    client,
  );
const callPage = (
  callId: string,
  client?: QueryClient,
  { missing = false, active = true }: { missing?: boolean; active?: boolean } = {},
) =>
  render(
    <AssistantCallPage
      conversationId="chs_1"
      active={active}
      callId={callId}
      nav={NAV}
      missing={missing}
      onShowInThread={noop}
      dispatch={noop}
    />,
    client,
  );

const measured = (context: Record<string, unknown>) => ({
  end: {
    model_id: "mdl_a",
    model_label: "Modèle A",
    context: { tokens: 64_000, window: 128_000, compact_at: 100_000, ...context },
  },
});

describe("the Conversation tab and its pages, closed", () => {
  const panes: [string, () => string][] = [
    ["the tab", () => overview(undefined, "chs_1", false)],
    ["the calls", () => callsPage(undefined, false)],
    ["a call", () => callPage("call_1", undefined, { active: false })],
  ];
  for (const [name, pane] of panes) {
    it(`holds ${name} in its loading shape, never an error or an empty list`, () => {
      const html = pane();
      expect(html).not.toContain(i18n.t("common:error.generic"));
      expect(html).not.toContain(i18n.t("chat:context.calls.empty"));
      expect(html).not.toContain(i18n.t("chat:context.calls.unknown"));
      expect(html.split('role="status"').length - 1).toBe(1);
    });
  }
});

describe("the Conversation tab", () => {
  it("draws a stored conversation: its context, what it used, its two pages, its record", () => {
    const client = stored(
      [
        { ...measured({}), calls: [toolPart("a"), toolPart("b", { state: "failed" })] },
        measured({}),
      ],
      {
        usage: { input_tokens: 1000, cache_read_input_tokens: 17_000, output_tokens: 400 },
        cost: 0.0123,
        cost_pricing_status: "priced",
      },
    );
    client.setQueryData(RUNS_SUMMARY_KEY, makeRunsSummary());
    client.setQueryData(integrationsKey, {
      object: "list",
      data: [
        { id: "@acme/airtable", display_name: "Airtable", icon: null },
        { id: "@acme/gmail", display_name: "Gmail", icon: null },
      ],
      hasMore: false,
    });
    const html = overview(client);
    const text = textOf(html);
    expect(text).toContain("64 k / 128 k tokens");
    expect(html).toContain('role="progressbar"');
    expect(text).toContain("Modèle A · 2 tours");
    expect(text).toContain("Coût estimé 0,0123 $ 18 k tokens lus · 400 générés");
    expect(text).toContain("Airtable, Gmail");
    expect(text).toContain("2 appels · 1 échec");
    expect(html).toContain('<span class="text-destructive">1 échec</span>');
    expect(text).toContain("Votre accès");
    expect(text).toContain("Messages 4");
    expect(text).toContain("chs_1");
    expect(text).not.toContain("résumé");
    // Its two pages, then the copy of its id.
    expect(html.split("<button").length - 1).toBe(3);
  });

  it("counts the turn in flight of a running conversation", () => {
    withLive([{ calls: [toolPart("a", { state: "unanswered" })] }], () => {
      const client = memberSpaceClient(spaces);
      seedSession(client);
      const text = textOf(overview(client));
      expect(text).toContain("1 appel ");
      expect(text).not.toContain("échec");
      expect(text).toContain("Messages 2");
      // Closing, it stays drawn on its way out.
      expect(textOf(overview(client, "chs_1", false))).toBe(text);
    });
  });

  it("holds the access alone for one not saved yet, never an error", () => {
    const html = overview(undefined, null);
    const text = textOf(html);
    expect(text).toContain(i18n.t("chat:context.unsaved"));
    expect(text).toContain("Votre accès");
    expect(html.split("<button").length - 1).toBe(1);
    expect(text).not.toContain(i18n.t("chat:context.overview.context"));
    expect(text).not.toContain(i18n.t("common:error.generic"));
  });

  it("says a context never measured, with no gauge", () => {
    const html = overview(stored([{}]));
    expect(textOf(html)).toContain(i18n.t("chat:context.overview.notMeasured"));
    expect(html).not.toContain('role="progressbar"');
  });

  it("says a window the model did not declare is assumed, and only then", () => {
    const assumed = textOf(overview(stored([measured({ window_assumed: true })])));
    expect(assumed).toContain("≈");
    expect(assumed).toContain(i18n.t("chat:contextUsage.windowAssumed", { window: "128 k" }));
    const declared = textOf(overview(stored([measured({})])));
    expect(declared).not.toContain("≈");
    expect(declared).not.toContain("valeur supposée");
  });

  it("says how many times the history was summarized, and in which turn last", () => {
    expect(textOf(overview(stored([{ summaries: 1 }, {}])))).toContain(
      "Historique déjà résumé 1 fois, au tour 1",
    );
    expect(textOf(overview(stored([{ summaries: 1 }, {}, { summaries: 1 }])))).toContain(
      "Historique déjà résumé 2 fois, la dernière au tour 3",
    );
  });

  it("says a failed read of the integrations in their row alone", () => {
    const client = stored([{}]);
    failRead(client, integrationsKey);
    const text = textOf(overview(client));
    expect(text).toContain("Intégrations");
    expect(text).toContain("Messages 2");
  });

  it("says a conversation the server does not hold", () => {
    const client = memberSpaceClient(spaces);
    failRead(client, sessionKey);
    expect(textOf(overview(client))).toContain(i18n.t("common:error.generic"));
  });
});

describe("what a conversation cost", () => {
  const paid = {
    usage: { input_tokens: 1000, output_tokens: 400 },
    cost: 0.1,
    cost_pricing_status: "priced",
  };
  type Sums = Parameters<typeof makeRunsSummary>[0];
  /** The conversation, having launched agents of both levels unless told. */
  function spent(
    { every, launched, below }: { every?: Sums; launched?: Sums; below?: Sums } = {},
    session: Record<string, unknown> = paid,
  ) {
    const client = stored([{}], session);
    const priced = { cost_pricing_status: "priced" } as const;
    const seed = (level: "root" | "sub" | undefined, sums: Sums) =>
      client.setQueryData(runsSummaryKey(level), makeRunsSummary({ ...priced, ...sums }));
    seed(undefined, { total: 3, cost: 0.5, ...every });
    seed("root", { total: 1, cost: 0.2, ...launched });
    seed("sub", { total: 2, cost: 0.3, ...below });
    return client;
  }
  const shares = (html: string) => [...html.matchAll(/style="flex:([\d.]+)"/g)].map(([, n]) => +n!);

  it("divides the total between the assistant, its agents and theirs", () => {
    const html = overview(spent());
    expect(textOf(html)).toContain(
      "Coût estimé 0,6000 $ Assistant 1 k tokens lus · 400 générés 0,1000 $ " +
        "1 agent lancé 0,2000 $ 2 sous-agents 0,3000 $",
    );
    // The bar is full whatever the amount.
    expect(shares(html)).toHaveLength(3);
    expect(shares(html).reduce((sum, share) => sum + share, 0)).toBeCloseTo(1);
    expect(html).toMatch(/<button[^>]*>1 agent lancé<\/button>/);
  });

  it("has no line for sub-agents when there is none", () => {
    const html = overview(
      spent({ every: { total: 1, cost: 0.2 }, below: { total: 0, cost: null } }),
    );
    expect(textOf(html)).toContain("Coût estimé 0,3000 $");
    expect(textOf(html)).toContain("1 agent lancé 0,2000 $");
    expect(textOf(html)).not.toContain("sous-agent");
    expect(shares(html)).toHaveLength(2);
  });

  it("says the assistant's cost is not known beside its agents' own", () => {
    const text = textOf(overview(spent({}, { usage: {}, cost: null, cost_pricing_status: null })));
    expect(text).toContain("Coût estimé 0,5000 $ Assistant — 1 agent lancé 0,2000 $");
  });

  it("marks a floor: an agent still going, a model without a rate", () => {
    const going = textOf(overview(spent({ every: { active: 1 }, below: { active: 1 } })));
    expect(going).toContain("Coût estimé 0,6000 $ *");
    expect(going).toContain("1 agent lancé 0,2000 $ 2 sous-agents 0,3000 $ *");
    const unpriced = textOf(
      overview(spent({}, { ...paid, cost: 0, cost_pricing_status: "unpriced" })),
    );
    expect(unpriced).toContain("Coût estimé 0,5000 $ *");
    expect(unpriced).toContain("400 générés — 1 agent lancé");
  });

  it("withholds the total until the agents' cost is read, and when it cannot be", () => {
    const waiting = textOf(overview(stored([{}], paid)));
    expect(waiting).toContain("Coût estimé");
    expect(waiting).not.toContain("$");
    const client = stored([{}], paid);
    client.setQueryDefaults(RUNS_SUMMARY_KEY, { retryOnMount: false });
    failRead(client, RUNS_SUMMARY_KEY);
    const failed = textOf(overview(client));
    expect(failed).toContain("Coût estimé Assistant 1 k tokens lus · 400 générés 0,1000 $ boom");
  });

  it("counts the assistant alone for a reader who reads no run", () => {
    const text = textOf(overview(stored([{}], paid, [testSpace("spc_a", ["chat:read"])])));
    expect(text).toContain("Coût estimé 0,1000 $ 1 k tokens lus");
    expect(text).not.toContain("Assistant 1 k");
  });

  it("is not drawn while nothing was spent", () => {
    const client = stored([{}]);
    client.setQueryData(RUNS_SUMMARY_KEY, makeRunsSummary());
    expect(textOf(overview(client))).not.toContain("Coût estimé");
  });
});

describe("the assistant's calls", () => {
  const { turns } = conversationTools(
    createChatThread()({
      entries: entriesOf([
        { calls: [toolPart("write_a"), toolPart("read_a", { lookup: true })] },
        { calls: [toolPart("mail", { integration: true }), toolPart("bad", { state: "failed" })] },
        { calls: [toolPart("read_b", { lookup: true })] },
      ]),
      live: [],
      pending: [],
      running: false,
    }),
  );
  const show = ({ item }: ConversationToolCall) =>
    ({
      label: item.name === "call_integration_tool" ? "Envoyer" : "Appeler",
      idText: item.callId,
      ...(item.name === "call_integration_tool"
        ? { subject: { kind: "integration", id: "@acme/gmail", display_name: "Gmail" } }
        : {}),
    }) as ShownCall;
  const kept = (filter: CallsFilter, search = "") =>
    filterCalls(turns, { filter, search }, show).map(({ number, calls }) => [
      number,
      calls.map(({ call }) => call.item.callId),
    ]);

  it("keeps the calls of the filter, the latest turn first, a turn left with none dropped", () => {
    expect(kept("actions")).toEqual([
      [2, ["mail", "bad"]],
      [1, ["write_a"]],
    ]);
    expect(kept("all")).toEqual([
      [3, ["read_b"]],
      [2, ["mail", "bad"]],
      [1, ["write_a", "read_a"]],
    ]);
    expect(kept("failures")).toEqual([[2, ["bad"]]]);
  });

  it("searches what a line shows: its label, its target, its integration", () => {
    expect(kept("all", " GMAIL ")).toEqual([[2, ["mail"]]]);
    expect(kept("all", "read_")).toEqual([
      [3, ["read_b"]],
      [1, ["read_a"]],
    ]);
    expect(kept("actions", "read_")).toEqual([]);
  });

  it("opens on the actions, each turn headed by its number and what was asked", () => {
    const html = callsPage(
      stored([
        { asked: "Vérifie\nles sources", calls: [toolPart("a", { durationMs: 1200 })] },
        { asked: "Merci" },
        {
          asked: "Compare",
          calls: [toolPart("b", { state: "failed" }), toolPart("c", { lookup: true })],
        },
      ]),
    );
    const text = textOf(html);
    expect(text).toContain("3 appels en 3 tours, dont 1 en échec");
    expect(text.indexOf("Tour 3 · Compare")).toBeGreaterThan(-1);
    expect(text.indexOf("Tour 1 · Vérifie les sources")).toBeGreaterThan(
      text.indexOf("Tour 3 · Compare"),
    );
    expect(text).not.toContain("Tour 2");
    expect(html.split("after:inset-0").length - 1).toBe(2);
    expect(textOf(html)).toContain(lasted(1200));
    // A failure is a cross named for assistive tech, its message left to the call's page.
    expect(html).toContain(`role="img" aria-label="${i18n.t("common:status.failed")}"`);
    expect(html).not.toContain("boom");
  });

  it("says when only lookups were made, and when nothing was called", () => {
    expect(callsPage(stored([{ calls: [toolPart("a", { lookup: true })] }]))).toContain(
      i18n.t("chat:context.calls.noAction"),
    );
    const none = callsPage(stored([{}]));
    expect(none).toContain(i18n.t("chat:context.calls.empty"));
    expect(none).not.toContain('type="search"');
  });

  it("says how many calls the agents made, once none of them goes", () => {
    const client = stored([{ calls: [toolPart("a")] }]);
    const line = (sum: Parameters<typeof makeRunsSummary>[0]) => {
      const counted = makeRunsSummary({ total: 3, tool_call_count: 40, ...sum });
      client.setQueryData(RUNS_SUMMARY_KEY, counted);
      return textOf(callsPage(client));
    };
    const agents = i18n.t("chat:context.agents.count", { count: 3 });
    const counted = i18n.t("chat:context.calls.byAgents", { count: 40, agents });
    const uncounted = i18n.t("chat:context.calls.byAgentsUncounted", { agents });
    expect(line({})).toContain(counted);
    expect(line({ active: 1 })).toContain(uncounted);
    expect(line({ tool_call_count: null })).toContain(uncounted);
    expect(line({ total: 0 })).not.toContain(i18n.t("chat:context.calls.seeAgents"));
  });

  it("reads the open chat's turn in flight: its call shimmers", () => {
    withLive([{ calls: [toolPart("live", { state: "unanswered" })] }], () => {
      expect(callsPage()).toContain("shimmer-text");
    });
  });
});

describe("the page of a call", () => {
  it("draws an answered call: its turn, its duration, what it was given, its way to the thread", () => {
    const html = callPage("a", stored([{}, { calls: [toolPart("a", { durationMs: 2500 })] }]));
    const text = textOf(html);
    expect(text).toContain(`Tour 2 · ${lasted(2500)} `);
    expect(text).toContain(i18n.t("chat:tool.detail.input"));
    expect(html).toContain(i18n.t("chat:context.showInThread"));
    expect(text).not.toContain(i18n.t("common:status.failed"));
    expect(text).not.toContain(i18n.t("chat:context.calls.notInThread"));
    expect(text).not.toContain(i18n.t("chat:context.calls.agent"));
  });

  it("leads to its line in the Trace of the run that made it, while its agent exists", () => {
    const client = stored([{}, { calls: [toolPart("a")] }]);
    const label = `aria-label="${i18n.t("agents:run.viewInTrace")}"`;
    const madeBy = (packageId: string | null) =>
      client.setQueryData(
        [
          "get",
          "/api/orgs/{orgId}/runs/{id}",
          { params: { path: { orgId: "org_1", id: "trn_1" } } },
        ],
        { id: "trn_1", packageId, spaceId: "spc_a" },
      );
    expect(callPage("a", client)).not.toContain(label);
    // Of an assistant deleted since, whichever is the reader's now.
    client.setQueryData(assistantKey("org_1"), { id: "@acme/assistant-2", spaceId: "spc_a" });
    madeBy(null);
    expect(callPage("a", client)).not.toContain(label);
    madeBy("@acme/assistant-1");
    const link = callPage("a", client).match(new RegExp(`<a[^>]*${label}[^>]*>`))?.[0];
    const href = /href="([^"]*)"/.exec(link ?? "")?.[1]?.replace(/&amp;/g, "&");
    // The assistant's message of the second turn is the fifth entry.
    expect(href).toBe(entryLink("/o/acme/s/spc_a/agents/@acme/assistant-1/runs/trn_1", "5", "a"));
    // One the transcript does not hold has no line there.
    expect(callPage("gone", client)).not.toContain(label);
  });

  it("draws a failed call, and one cut before its answer, with why", () => {
    const failed = textOf(callPage("x", stored([{ calls: [toolPart("x", { state: "failed" })] }])));
    expect(failed).toContain(`Tour 1 · ${i18n.t("common:status.failed")}`);
    expect(failed).toContain("boom");
    const cut = callPage("x", stored([{ calls: [toolPart("x", { state: "unanswered" })] }]));
    expect(textOf(cut)).toContain(i18n.t("chat:transcript.tool.interrupted"));
  });

  it("draws a running call", () => {
    withLive([{ calls: [toolPart("live", { state: "unanswered" })] }], () => {
      const text = textOf(callPage("live"));
      expect(text).toContain(`Tour 1 · ${i18n.t("common:status.running")}`);
      expect(text).not.toContain(i18n.t("chat:tool.detail.error"));
    });
  });

  it("says a call it does not know", () => {
    const html = callPage("gone", stored([{ calls: [toolPart("a")] }]));
    expect(html).toContain(i18n.t("chat:context.calls.unknown"));
    expect(html).not.toContain(i18n.t("chat:context.showInThread"));
  });

  it("says that the last reveal found no line", () => {
    const client = stored([{ calls: [toolPart("a")] }]);
    expect(callPage("a", client, { missing: true })).toContain(
      i18n.t("chat:context.calls.notInThread"),
    );
  });

  it("draws the agent it launched, as the list does", () => {
    const launch = toolPart("run", {
      name: "start_run",
      args: { scope: "@acme", name: "bot" },
      response: { id: "run_1", object: "run", status: "success", packageId: "@acme/bot" },
    });
    const client = stored([{ calls: [launch] }]);
    const run: EnrichedRun = makeRun({
      id: "run_1",
      spaceId: "spc_a",
      agent_name: "Relire le plan",
      cost: 0.1,
      cost_pricing_status: "priced",
    });
    client.setQueryData(
      ["get", "/api/orgs/{orgId}/runs/{id}", { params: { path: { orgId: "org_1", id: "run_1" } } }],
      run,
    );
    const text = textOf(callPage("run", client));
    expect(text).toContain(i18n.t("chat:context.calls.agent"));
    expect(text).toContain("Relire le plan");
  });

  it("names the agent of a continued run, called by a bare name, as the Agents tab does", () => {
    const continued = (response: unknown) => {
      const client = stored([
        { calls: [toolPart("run", { name: "continue_run", args: { agent: "bot" }, response })] },
      ]);
      client.setQueryData(agentsKeys.list("org_1", ACROSS_SPACES), [
        { id: "@acme/bot", display_name: "Relecteur" },
      ]);
      return textOf(callPage("run", client));
    };
    const label = i18n.t("chat:tool.name.continue_run");
    const run = { id: "run_1", status: "success", packageId: "@acme/bot" };
    const named = continued(run);
    expect(named).toContain(label);
    expect(named).toContain("Relecteur");
    // A refused one names no package: it keeps the name it was called with.
    const refused = continued({ code: "previous_run_not_finished", error: "Still working." });
    expect(refused).toContain("bot");
    expect(refused).not.toContain("Relecteur");
  });
});

describe("the access page", () => {
  const page = (client: QueryClient, { spanning = false } = {}) =>
    render(<ConversationAccessPage conversationId="chs_1" nav={NAV} />, client, { spanning });
  const GRANTS = [
    ...["chat:read", "chat:write", "mcp:read", "mcp:invoke"],
    ...["agents:run", "runs:read", "files:read", "integrations:connect"],
  ];
  /** The rights granted, off the page's list. */
  const granted = (html: string) => html.split("lucide-check").length - 1;
  const line = (client: QueryClient) =>
    textOf(overview(client)).match(/Votre accès (.*?) Créée/)![1];

  it("lists an owner's rights under the sentence that the assistant acts with them", () => {
    const client = stored([{}], {}, [testSpace("spc_a", GRANTS), testSpace("spc_b", GRANTS)]);
    client.setQueryData(
      ["orgs"],
      [{ id: "org_1", name: "Acme", slug: "acme", role: "owner", permissions: [] }],
    );
    const html = page(client, { spanning: true });
    expect(textOf(html)).toContain(i18n.t("chat:context.access.subtitle"));
    expect(textOf(html)).toContain(i18n.t("settings:orgSettings.roleOwner"));
    expect(granted(html)).toBeGreaterThan(1);
    expect(line(client)).toEndWith(`${granted(html)} droits, dans 2 espaces`);
  });

  it("judges a conversation limited to its space on that space alone", () => {
    const held = [testSpace("spc_a", ["chat:read"]), testSpace("spc_b", GRANTS)];
    const everywhere = stored([{}], {}, held);
    const limited = stored([{}], { restricted: true }, held);
    expect(granted(page(limited))).toBeLessThan(granted(page(everywhere)));
    expect(line(limited)).not.toContain("espaces");
  });

  it("names one space in the singular", () => {
    const client = stored([{}], {}, [testSpace("spc_a", GRANTS)]);
    expect(line(client)).toEndWith(`${granted(page(client))} droits, dans 1 espace`);
  });

  it("says a conversation that could not be read", () => {
    const client = memberSpaceClient(spaces);
    failRead(client, sessionKey);
    expect(textOf(page(client))).toContain(i18n.t("common:error.generic"));
  });
});
