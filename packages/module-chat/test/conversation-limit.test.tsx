// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation's origin space and limit: what its first message carries, when « Limiter à… » is
 * on offer, the PATCH that changes it (optimistic, rolled back), the chip, where a limited
 * conversation's tool calls are read, and the space a file is attached in.
 */

import { describe, expect, it } from "bun:test";
import { useState, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";

import { creationFields, useConversationLimit } from "../src/ui/conversation-limit.ts";
import {
  ConversationScopeProvider,
  limitAvailability,
  limitedSpaceOf,
  type ConversationScope,
} from "../src/ui/conversation-scope.ts";
import { useOffersContextAllSpaces } from "../src/ui/composer-panel.ts";
import { ComposerTools } from "../src/ui/composer-tools.tsx";
import { ComposerToolsPanel, LimitLevel } from "../src/ui/composer-tools-panel.tsx";
import {
  ChatHostProvider,
  ChatTransportProvider,
  type AttachTarget,
} from "../src/ui/runtime-context.ts";
import { createMessageQueue } from "../src/ui/message-queue.ts";
import {
  assistantOnly,
  sessionQueryKey,
  sessionsQueryKey,
  type SessionHistory,
  type SessionsCache,
  type SessionSummary,
} from "../src/ui/sessions.ts";
import { ThreadDraftProvider } from "../src/ui/thread-draft-provider.tsx";
import { useSessions, useSessionDetail } from "../src/ui/use-sessions.ts";
import { transportOf, transportOver } from "./fake-request.ts";
import { DEFAULT_STORED_SKILLS } from "../src/ui/chat-skills.ts";
import { conversationScope, sessionRow, testHost } from "./test-host.ts";
import { ThreadRuntime } from "./thread-fixture.tsx";

/** The thread whose message the composer's tools are for. */
const InThread = ({ children }: { children: ReactNode }) => (
  <ThreadRuntime messages={[]}>
    <ThreadDraftProvider draftKey="new" queue={createMessageQueue()}>
      {children}
    </ThreadDraftProvider>
  </ThreadRuntime>
);

describe("what the first message carries", () => {
  it("is the origin space, and the limit only when it is on", () => {
    expect(creationFields({ spaceId: "spc_a", restricted: false })).toEqual({ spaceId: "spc_a" });
    expect(creationFields({ spaceId: "spc_a", restricted: true })).toEqual({
      spaceId: "spc_a",
      restricted: true,
    });
  });

  it("is nothing from « Tous les espaces », whatever was toggled", () => {
    expect(creationFields({ spaceId: null, restricted: false })).toEqual({});
    expect(creationFields({ spaceId: null, restricted: true })).toEqual({});
  });
});

describe("when the limit is on offer", () => {
  const scope = (originSpaceId: string | null, restricted = false, generating = false) => ({
    originSpaceId,
    restricted,
    generating,
  });

  it("decides the entry from the scope and the acting set", () => {
    const cases: [ReturnType<typeof scope>, string[] | null, unknown][] = [
      // An origin: one click while the chat acts there, never another space instead.
      [scope("spc_a"), ["spc_a", "spc_b"], { kind: "toggle", spaceId: "spc_a" }],
      [scope("spc_x"), ["spc_a", "spc_b"], { kind: "unavailable", reason: "outside" }],
      // No origin: the one acting space, else a choice among them, else none.
      [scope(null), ["spc_a"], { kind: "toggle", spaceId: "spc_a" }],
      [scope(null), ["spc_a", "spc_b"], { kind: "choose", spaceIds: ["spc_a", "spc_b"] }],
      [scope(null), [], { kind: "unavailable", reason: "no-acting-space" }],
      // A limited conversation can always be released.
      [scope("spc_x", true), [], { kind: "toggle", spaceId: "spc_x" }],
      [scope("spc_x", true), null, { kind: "toggle", spaceId: "spc_x" }],
      // No reason while the acting set is not known.
      [scope("spc_a"), null, { kind: "unavailable", reason: null }],
      [scope(null), null, { kind: "unavailable", reason: null }],
    ];
    for (const [s, acting, expected] of cases) {
      expect(limitAvailability(s, acting)).toEqual(expected as never);
    }
  });

  it("is « generating » while a turn generates, even to release the limit (the server refuses)", () => {
    for (const restricted of [false, true]) {
      for (const origin of ["spc_a", "spc_x", null]) {
        for (const acting of [[], ["spc_a"], ["spc_a", "spc_b"]]) {
          expect(limitAvailability(scope(origin, restricted, true), acting)).toEqual({
            kind: "unavailable",
            reason: "generating",
          });
        }
      }
    }
  });
});

describe("changing the limit of an existing conversation", () => {
  function conversation(spaceId: string | null, touched: string[], restricted = false) {
    const qc = new QueryClient();
    const row = sessionRow({ title: "Title", spaceId, restricted, space_ids: touched });
    const detailKey = sessionQueryKey("org_1", row.id);
    const listKey = sessionsQueryKey("org_1", "spc_a");
    function seed(changes: Partial<SessionSummary>) {
      qc.setQueryData<SessionHistory>(detailKey, {
        ...row,
        ...changes,
        skills: DEFAULT_STORED_SKILLS,
        head_turn_id: null,
        versions: [],
        createdAt: "",
        usage: { input_tokens: 0, output_tokens: 0 },
        cost: null,
        cost_pricing_status: null,
      });
      qc.setQueryData<SessionsCache>(listKey, {
        pages: [{ data: [{ ...row, ...changes }], hasMore: false }],
        pageParams: [undefined],
      });
    }
    seed({});
    const response = Promise.withResolvers<Response>();
    const requested = Promise.withResolvers<unknown>();
    const transport = transportOver(async (path, init) => {
      expect(path).toBe("/api/orgs/org_1/chat/sessions/chs_1");
      expect(init?.method).toBe("PATCH");
      requested.resolve(JSON.parse(String(init?.body)));
      const res = await response.promise;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    }, "spc_a");
    const settled = new Promise<void>((resolve) => {
      const off = qc.getMutationCache().subscribe(({ mutation }) => {
        if (mutation?.state.status === "success" || mutation?.state.status === "error") {
          off();
          resolve();
        }
      });
    });
    function read() {
      let scope!: ConversationScope;
      let copies!: Array<SessionSummary | undefined | null>;
      function Probe() {
        const list = assistantOnly(useSessions().data?.[0]) ?? undefined;
        const detail = useSessionDetail(row.id).data;
        copies = [list, detail];
        scope = useConversationLimit({
          id: row.id,
          transport,
          persistedAtMount: true,
          stored: list,
          selectedSpaceId: undefined,
          generating: false,
        }).scope;
        return null;
      }
      renderToStaticMarkup(
        <QueryClientProvider client={qc}>
          <ChatTransportProvider value={transport}>
            <Probe />
          </ChatTransportProvider>
        </QueryClientProvider>,
      );
      return { scope, copies };
    }
    async function finish(status: number) {
      response.resolve(new Response(null, { status }));
      await settled;
    }
    return { read, seed, requested: requested.promise, finish };
  }

  it("shows the chosen origin on every reader before the server answers and keeps it on success", async () => {
    const c = conversation(null, ["spc_a"]);
    c.read().scope.limitTo("spc_b");
    expect(await c.requested).toEqual({ restricted: true, spaceId: "spc_b" });
    const limited = { spaceId: "spc_b", restricted: true, space_ids: ["spc_b", "spc_a"] };
    for (const copy of c.read().copies) expect(copy).toMatchObject(limited);
    await c.finish(204);
    for (const copy of c.read().copies) expect(copy).toMatchObject(limited);
  });

  it("preserves changes received during a refused PATCH, including the server's touched-space order", async () => {
    for (const touched of [["spc_a"], ["spc_a", "spc_b"]]) {
      const c = conversation(null, touched);
      c.read().scope.limitTo("spc_b");
      await c.requested;
      const newer = { title: "Renamed", space_ids: [...touched, "spc_c"] };
      c.seed(newer);
      for (const copy of c.read().copies) {
        expect(copy).toMatchObject({
          title: newer.title,
          restricted: true,
          space_ids: ["spc_b", "spc_a", "spc_c"],
        });
      }
      await c.finish(409);
      for (const copy of c.read().copies) {
        expect(copy).toMatchObject({ ...newer, spaceId: null, restricted: false });
      }
    }
  });

  it("sends only restricted for an existing origin and shows the stored limit on refusal", async () => {
    const c = conversation("spc_a", ["spc_a"], true);
    c.read().scope.lift();
    expect(await c.requested).toEqual({ restricted: false });
    for (const copy of c.read().copies) expect(copy?.restricted).toBe(false);
    await c.finish(400);
    for (const copy of c.read().copies) expect(copy?.restricted).toBe(true);
  });
});

describe("changing the limit of a conversation created in this mount", () => {
  it("shows the pending limit though no list holds it yet", () => {
    const qc = new QueryClient();
    const transport = transportOver(() => new Promise<Response>(() => {}));
    let seen!: ConversationScope;
    const steps: Array<(scope: ConversationScope, getCreation: () => unknown) => void> = [
      (_, getCreation) => getCreation(),
      (scope) => scope.limitTo("spc_b"),
    ];
    function Harness() {
      const [, rerender] = useState(0);
      const limit = useConversationLimit({
        id: "chs_new",
        transport,
        persistedAtMount: false,
        stored: undefined,
        selectedSpaceId: undefined,
        generating: false,
      });
      seen = limit.scope;
      const step = steps.shift();
      if (step) {
        step(limit.scope, limit.getCreation);
        rerender((n) => n + 1);
      }
      return null;
    }
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );
    expect(seen).toMatchObject({ originSpaceId: "spc_b", restricted: true, pending: true });
  });

  it("stops following the selection once the first message is sent", () => {
    const qc = new QueryClient();
    const taken: unknown[] = [];
    let seen!: ConversationScope;
    let step = 0;
    function Harness() {
      const [selected, setSelected] = useState("spc_a");
      const limit = useConversationLimit({
        id: "chs_new",
        transport: undefined,
        persistedAtMount: false,
        stored: undefined,
        selectedSpaceId: selected,
        generating: false,
      });
      seen = limit.scope;
      if (step === 0) {
        step = 1;
        taken.push(limit.getCreation());
        setSelected("spc_c");
      } else if (step === 1) {
        step = 2;
        taken.push(limit.getCreation());
      }
      return null;
    }
    renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>,
    );
    const first = { spaceId: "spc_a", restricted: true };
    expect(taken).toEqual([first, first]);
    expect(seen).toMatchObject({ originSpaceId: "spc_a", restricted: true });
  });
});

describe("the space a limited conversation acts in", () => {
  it("pins the origin only while the conversation is limited", () => {
    expect(limitedSpaceOf({ originSpaceId: "spc_a", restricted: true })).toBe("spc_a");
    expect(limitedSpaceOf({ originSpaceId: "spc_a", restricted: false })).toBeUndefined();
    expect(limitedSpaceOf({ originSpaceId: null, restricted: true })).toBeUndefined();
  });
});

describe("a new conversation's default limit", () => {
  type Step = [selected: string | undefined, act: ((scope: ConversationScope) => void) | null];

  /**
   * The draft's limit after `steps`, each run on a render under the space it names as selected
   * (`undefined`: « Tous les espaces ») and acting on the scope that render shows. A state update
   * of the rendering component re-renders it at once, even statically.
   */
  function across(steps: Step[]): ReturnType<typeof useConversationLimit> {
    let seen: ReturnType<typeof useConversationLimit> | undefined;
    const queue = [...steps];
    function Harness() {
      const [selected, setSelected] = useState(steps[0]![0]);
      seen = useConversationLimit({
        id: "chs_new",
        transport: undefined,
        persistedAtMount: false,
        stored: undefined,
        selectedSpaceId: selected,
        generating: false,
      });
      const step = queue.shift();
      if (step) {
        step[1]?.(seen.scope);
        const next = queue[0];
        if (next) setSelected(next[0]);
      }
      return null;
    }
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <Harness />
      </QueryClientProvider>,
    );
    return seen!;
  }

  it("carries what the scope shows: limited where it starts, nothing from the overview", () => {
    expect(across([["spc_a", null]]).getCreation()).toEqual({ spaceId: "spc_a", restricted: true });
    expect(across([[undefined, null]]).getCreation()).toEqual({});
  });

  it("follows the choices made and the space selected before the first message", () => {
    const limitB = (s: ConversationScope) => s.limitTo("spc_b");
    const lift = (s: ConversationScope) => s.lift();
    const none = { originSpaceId: null, restricted: false };
    const cases: [string, Step[], { originSpaceId: string | null; restricted: boolean }][] = [
      ["started in a space", [["spc_a", null]], { originSpaceId: "spc_a", restricted: true }],
      ["started in the overview", [[undefined, null]], none],
      [
        "limited from the overview",
        [[undefined, limitB]],
        { originSpaceId: "spc_b", restricted: true },
      ],
      ["limited then lifted in the overview", [[undefined, (s) => (limitB(s), lift(s))]], none],
      ["lifted in a space", [["spc_a", lift]], { originSpaceId: "spc_a", restricted: false }],
      [
        "a space selected after a choice in the overview",
        [
          [undefined, limitB],
          ["spc_a", null],
        ],
        { originSpaceId: "spc_a", restricted: true },
      ],
      [
        "another space selected after a lift",
        [
          ["spc_a", lift],
          ["spc_c", null],
        ],
        { originSpaceId: "spc_c", restricted: true },
      ],
      [
        "back to the overview after a choice",
        [
          [undefined, limitB],
          ["spc_a", null],
          [undefined, null],
        ],
        none,
      ],
      [
        "the overview after a lift",
        [
          ["spc_a", lift],
          [undefined, null],
        ],
        none,
      ],
    ];
    for (const [name, steps, expected] of cases) {
      expect({ name, ...across(steps).scope }).toMatchObject({ name, ...expected });
    }
  });
});

describe("the composer's limit chip", () => {
  const host = testHost({
    t: (key, options) => (options ? `${key}|${String(options.name)}` : key),
    actingSpaceIds: ["spc_a"],
    renderSpaces: (ids) => <i data-spaces={ids.join(",")}>Studio</i>,
    useSpaceLabelOf: () => (id) => (id === "spc_a" ? "Studio" : undefined),
  });

  function html(scope: ConversationScope) {
    return renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ChatHostProvider value={host}>
          <ConversationScopeProvider value={scope}>
            <InThread>
              <TooltipProvider>
                <ComposerTools />
              </TooltipProvider>
            </InThread>
          </ConversationScopeProvider>
        </ChatHostProvider>
      </QueryClientProvider>,
    );
  }

  it("names the space and offers to lift the limit when the conversation is limited", () => {
    const out = html(conversationScope({ originSpaceId: "spc_a", restricted: true }));
    expect(out).toContain('data-testid="composer-limit-chip"');
    expect(out).toContain('data-spaces="spc_a"');
    expect(out).not.toMatch(/aria-label="composer\.limit\.undo\|Studio" disabled/);
    expect(html(conversationScope({ originSpaceId: "spc_a" }))).not.toContain(
      "composer-limit-chip",
    );
  });

  it('keeps the desktop\'s tools out of a phone and gives it one "+"', () => {
    const out = html(conversationScope({ originSpaceId: "spc_a", restricted: true }));
    // The cluster (attach, settings, chips) is hidden below md; the "+" is hidden from md.
    expect(out).toMatch(/class="flex min-w-0 items-center gap-1\.5 max-md:hidden"/);
    expect(out).toContain('data-testid="composer-plus"');
    expect(out).toMatch(
      /class="[^"]*md:hidden[^"]*"[^>]*aria-label="composer\.tools"|aria-label="composer\.tools"[^>]*class="[^"]*md:hidden/,
    );
    // One line: nothing wraps the cluster.
    expect(out).not.toContain("flex-wrap");
  });

  it("draws no model pill: the model is a level of the tools panel", () => {
    const out = html(conversationScope({ originSpaceId: "spc_a" }));
    expect(out).not.toContain("model.select");
    expect(out).toContain('aria-label="composer.tools"');
  });

  it("cannot be lifted while a turn generates or a change is in flight", () => {
    for (const busy of [{ generating: true }, { pending: true }]) {
      const out = html(conversationScope({ originSpaceId: "spc_a", restricted: true, ...busy }));
      expect(out).toMatch(/aria-label="composer\.limit\.undo\|Studio" disabled=""/);
    }
  });

  it("says the generic sentence for a space the host cannot name, never « this space »", () => {
    const out = html(conversationScope({ originSpaceId: "spc_unseen", restricted: true }));
    expect(out).toContain("composer.limitChip.generic");
    expect(out).toContain('aria-label="composer.limit.undoGeneric"');
    expect(out).not.toContain("spc_unseen");
  });
});

describe("the tools panel's limit rows", () => {
  const names: Record<string, string> = { spc_a: "Studio", spc_b: "Atelier" };

  function entry(
    scope: ConversationScope,
    actingSpaceIds: string[],
    body: ReactNode = <ComposerToolsPanel />,
    assistantSettings: ReactElement | null = null,
  ) {
    const host = testHost({
      assistantSettings,
      t: (key, options) => (options ? `${key}|${String(options.name)}` : key),
      actingSpaceIds,
      renderSpaces: (ids, options) =>
        options?.tilesOnly ? (
          <i data-tiles={ids.join(",")} />
        ) : (
          <i data-spaces={ids.join(",")}>{names[ids[0]!]}</i>
        ),
      useSpaceLabelOf: () => (id) => (id ? names[id] : undefined),
    });
    return renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <ChatHostProvider value={host}>
          <ConversationScopeProvider value={scope}>
            <InThread>{body}</InThread>
          </ConversationScopeProvider>
        </ChatHostProvider>
      </QueryClientProvider>,
    );
  }

  it("ends on the link to the assistant's settings, where the host gives one", () => {
    const rows = (link: ReactElement | null) =>
      entry(conversationScope(), ["spc_a", "spc_b"], undefined, link);
    const out = rows(<a href="/assistant" />);
    expect(out).toMatch(
      /<a href="\/assistant" class="[^"]*min-h-12[^"]*" data-testid="composer-assistant-settings">/,
    );
    expect(out.indexOf("composer.assistantSettings")).toBeGreaterThan(
      out.indexOf("composer-context-all-spaces-item"),
    );
    expect(rows(null)).not.toContain("composer.assistantSettings");
  });

  it("toggle: limits in one click, naming the space", () => {
    const out = entry(conversationScope({ originSpaceId: "spc_a" }), ["spc_a", "spc_b"]);
    expect(out).toContain('role="switch"');
    expect(out).toContain("composer.limit|Studio");
    expect(out).toContain('data-testid="composer-limit-item"');
    expect(out).not.toContain('role="group"');
  });

  it("choose: a row opening a level, the spaces kept off the panel's rows", () => {
    const out = entry(conversationScope(), ["spc_a", "spc_b"]);
    expect(out).toContain('data-testid="composer-limit-item"');
    expect(out).toContain("composer.limit.generic");
    expect(out).toContain("lucide-chevron-right");
    expect(out).not.toContain("data-spaces=");
    // The limit is a plain row here; the panel's one switch is the every-space context.
    expect(out).toMatch(/<button type="button" class="[^"]*" data-testid="composer-limit-item">/);
    expect(out.match(/role="switch"/g)).toHaveLength(1);
    expect(out).toContain('data-testid="composer-context-all-spaces-item"');
  });

  it("offers the every-space context only to a conversation that can use several spaces", () => {
    const one = entry(conversationScope(), ["spc_a"]);
    expect(one).not.toContain("composer-context-all-spaces-item");
    const limited = entry(conversationScope({ originSpaceId: "spc_a", restricted: true }), [
      "spc_a",
      "spc_b",
    ]);
    expect(limited).not.toContain("composer-context-all-spaces-item");
  });

  it("choose level: lists the acting spaces, each a row the host names", () => {
    const out = entry(conversationScope(), ["spc_a", "spc_b"], <LimitLevel onPicked={() => {}} />);
    expect(out).toContain('data-testid="composer-limit-spaces"');
    // A row's label: the tile alone where the icons sit, the name in the row's own text.
    expect(out).toContain('data-tiles="spc_a"');
    expect(out).toContain('data-tiles="spc_b"');
    expect(out).toContain('<span class="min-w-0 truncate">Studio</span>');
    expect(out).toContain('<span class="min-w-0 truncate">Atelier</span>');
    expect(out).not.toContain("data-spaces=");
    expect(out).not.toContain('disabled=""');
  });

  it("choose level: inert while a change is in flight", () => {
    const out = entry(
      conversationScope({ pending: true }),
      ["spc_a", "spc_b"],
      <LimitLevel onPicked={() => {}} />,
    );
    expect(out.match(/disabled=""/g)?.length).toBe(2);
  });

  it("choose level: says why once the choice is no longer offered", () => {
    const out = entry(
      conversationScope({ generating: true }),
      ["spc_a", "spc_b"],
      <LimitLevel onPicked={() => {}} />,
    );
    expect(out).not.toContain("composer-limit-spaces");
    expect(out).toMatch(/disabled=""[^>]*data-testid="composer-limit-item"/);
    expect(out).toContain("composer.limit.generating");
  });

  it("unavailable: inert, with its reason", () => {
    const out = entry(conversationScope({ originSpaceId: "spc_x" }), ["spc_a"]);
    expect(out).toMatch(/disabled=""[^>]*data-testid="composer-limit-item"/);
    expect(out).toContain("composer.limit.outside");
    expect(out).not.toContain('role="switch"');
  });
});

describe("the composer's attach button", () => {
  /** In « Tous les espaces » with several acting spaces: the destination is never asked. */
  function render(attachTarget: AttachTarget) {
    const host = testHost({ actingSpaceIds: ["spc_a", "spc_b"], attachTarget });
    const transport = transportOf(() => ({}), null);
    return renderToStaticMarkup(
      <ChatHostProvider value={host}>
        <ChatTransportProvider value={transport}>
          <InThread>
            <TooltipProvider>
              <ComposerTools />
            </TooltipProvider>
          </InThread>
        </ChatTransportProvider>
      </ChatHostProvider>,
    );
  }

  it("opens the picker directly in a multi-space view, with no space question", () => {
    const out = render({ spaceId: "spc_me" });
    expect(out).toMatch(/<button[^>]*aria-label="composer.attach"/);
    expect(out).not.toMatch(/<button[^>]*aria-label="composer.attach"[^>]*disabled=""/);
    expect(out).not.toContain("composer.attach.choose");
  });

  it("is disabled with its reason until the personal space is known", () => {
    const out = render({ unavailable: "loading" });
    expect(out).toMatch(/<button[^>]*aria-label="composer.attach"[^>]*disabled=""/);
    expect(out).toContain("composer.attachUnavailable");
  });

  it.each([
    ["a role preview has no personal space", "preview", "composer.attachPreview"],
    ["the spaces could not be read", "error", "composer.attachError"],
  ] as const)("says %s, rather than loading", (_what, unavailable, reason) => {
    const out = render({ unavailable });
    expect(out).toContain(reason);
    expect(out).not.toContain("composer.attachUnavailable");
  });
});

describe("when the every-space context switch is on offer", () => {
  const offered = (acting: string[], restricted: boolean): boolean => {
    let seen: boolean | undefined;
    function Probe() {
      seen = useOffersContextAllSpaces();
      return null;
    }
    renderToStaticMarkup(
      <ChatHostProvider value={testHost({ actingSpaceIds: acting })}>
        <ConversationScopeProvider value={conversationScope({ restricted })}>
          <Probe />
        </ConversationScopeProvider>
      </ChatHostProvider>,
    );
    return seen!;
  };

  it("is on offer only to a conversation that can act in more than one space and is not limited", () => {
    expect(offered(["spc_a", "spc_b"], false)).toBe(true);
    expect(offered(["spc_a"], false)).toBe(false);
    expect(offered(["spc_a", "spc_b"], true)).toBe(false);
  });
});
