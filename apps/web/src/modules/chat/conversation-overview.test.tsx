// SPDX-License-Identifier: Apache-2.0

/** The Info tab and the page it opens, the reader's access: each stands on what the conversation holds. */

import { describe, expect, it } from "bun:test";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { failRead, renderInSpace, memberSpaceClient, testSpace } =
  await import("../../test/space-context.ts");
const { RUNS_SUMMARY_KEY, makeRunsSummary, runsSummaryKey } =
  await import("../../test/run-fixture.ts");
const { SESSION_KEY, seedSession, storedConversation, toolPart, withLiveConversation } =
  await import("../../test/conversation-fixture.ts");
const { inPanel } = await import("../../test/panel-frame.tsx");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { ConversationOverview } = await import("./conversation-overview.tsx");
const { ConversationAccessPage } = await import("./conversation-access-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common", "settings", "agents"]);

const spaces = [testSpace("spc_a", ["chat:read", "runs:read", "files:read"])];
const noop = () => {};
const NAV = { label: "Infos", onClick: noop };

const integrationsKey: QueryKey = [
  "get",
  "/api/orgs/{orgId}/chat/sessions/{id}/integrations",
  { params: { path: { orgId: "org_1", id: "chs_1" } } },
];
/** The member's client holding the conversation as the server stores it. */
const stored = (
  turns: Parameters<typeof storedConversation>[1],
  session: Record<string, unknown> = {},
  held = spaces,
) => storedConversation(memberSpaceClient(held), turns, session);

/** What the html says, its markup left out, on one line. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ");

const render = (
  node: React.ReactElement,
  queryClient: QueryClient = memberSpaceClient(spaces),
  { spanning = false }: { spanning?: boolean } = {},
) => renderInSpace(inPanel(node), { queryClient, spanning });

const overview = (client?: QueryClient, id: string | null = "chs_1") =>
  render(<ConversationOverview conversationId={id} dispatch={noop} />, client);
const measured = (context: Record<string, unknown>) => ({
  end: {
    model_id: "mdl_a",
    model_label: "Modèle A",
    context: { tokens: 64_000, window: 128_000, compact_at: 100_000, ...context },
  },
});

describe("the Info tab", () => {
  it("draws a stored conversation: its context, what it used, its access, its record", () => {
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
    expect(text).toContain("Votre accès");
    expect(text).toContain("Messages 4");
    expect(text).toContain("chs_1");
    expect(text).not.toContain("résumé");
    // Its page, then the copy of its id: its calls are in the Trace.
    expect(html.split("<button").length - 1).toBe(2);
    expect(text).not.toContain("appel");
  });

  it("counts the turn in flight of a running conversation", () => {
    withLiveConversation([{ calls: [toolPart("a", { state: "unanswered" })] }], () => {
      const client = memberSpaceClient(spaces);
      seedSession(client);
      expect(textOf(overview(client))).toContain("Messages 2");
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
    failRead(client, SESSION_KEY);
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
    failRead(client, SESSION_KEY);
    expect(textOf(page(client))).toContain(i18n.t("common:error.generic"));
  });
});
