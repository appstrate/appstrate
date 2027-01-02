// SPDX-License-Identifier: Apache-2.0

/** A run's page mounted for real over a fake API that holds one exchange, for the tests of its Journal. */

import { afterAll, afterEach, beforeAll, beforeEach, spyOn } from "bun:test";
import { act, Suspense, type ReactNode } from "react";
import { Route, Routes, useLocation, useNavigate, useNavigationType } from "react-router";
import { TooltipProvider } from "@appstrate/ui/components/tooltip";
import type { AgentMessageDeclaration } from "@appstrate/core/agent-message";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ChatAgentCommand } from "@appstrate/shared-types/chat/commands";
import type { AgentConversationRow } from "@appstrate/module-chat/unread";
import { client } from "../api/client.ts";
import { ApiError } from "../api/errors.ts";
import { ShellBreadcrumb } from "../components/shell-breadcrumb.tsx";
import { HeaderSlotOutlet, ShellFrameProvider } from "../components/shell-header-slots.tsx";
import type { OrgModelInfo } from "../hooks/use-models.ts";
import type { RunPageState } from "../hooks/use-run-page-href.ts";
import { chatAgentRest, chatRest, chatStartRest, runRest, studioPath } from "../lib/addresses.ts";
import { runExchangeKeys, runKeys } from "../lib/query-keys.ts";
import { orgSlugStore } from "../lib/request-scope.ts";
import { RunDetailPage } from "../pages/run-detail.tsx";
import { authStore } from "../stores/auth-store.ts";
import { drafts } from "../stores/composer-drafts.ts";
import { uploads } from "../stores/uploads.ts";
import { agentConversationRow } from "../../../../packages/module-chat/test/test-host.ts";
import { propsOf } from "../../../../packages/ui/test/plain-document.ts";
import { mountNode, nameOf } from "./mount-node.tsx";
import { PageRequest } from "./page-request.ts";
import { continuing, makeRun } from "./run-fixture.ts";
import { testSpace } from "./space-context.ts";

const MEMBER = ["runs:read", "agents:read", "files:read"];

/** Run `n` of the exchange `run_1` opened, which it continues after `after`; its reader launched it. */
export const message = (
  n: number,
  after: number | null,
  over: Partial<EnrichedRun> = {},
): EnrichedRun =>
  makeRun({
    id: `run_${n}`,
    runNumber: n,
    spaceId: "spc_a",
    userId: "usr_me",
    runOrigin: "platform",
    version_ref: "1.0.0",
    root_run_id: null,
    message_session_id: null,
    agent_name: "reporter",
    message: { text: `Question ${n}`, files: [] },
    input: null,
    can_message: true,
    file_counts: { input: 0, output: 0 },
    tool_call_count: 0,
    cost: 0.01,
    unread: false,
    ...(after === null
      ? { previous_response_id: null, previous_run: null, exchange_id: null }
      : { ...continuing({ id: `run_${after}`, runNumber: after }), exchange_id: "run_1" }),
    ...over,
  });

/** What the agent wrote, as its transcript holds it. */
export const said = (text: string, id = "1") => ({
  id,
  turn_id: "t",
  kind: "message",
  role: "assistant",
  parts: [{ type: "text", content: text }],
});

interface Posted {
  params: { path?: object; query?: object };
  body: Record<string, unknown>;
}

interface ListedAgent {
  id: string;
  message?: AgentMessageDeclaration | null;
  display_name?: string;
  icon?: string;
  color?: string;
  is_assistant?: boolean;
  message_space_ids?: string[];
}

interface Shown {
  permissions?: string[];
  /** The run whose page it is; the last one by default. */
  at?: string;
  space?: "spc_a" | "spc_b" | "all";
  /** What else the address says: the tab of the panel, a line. */
  rest?: string;
  /** By run; a function answers instead, whole (a failure, an answer that waits, one page of several). */
  transcripts?: Record<string, unknown[] | (() => unknown)>;
  /** Those of a run (`runId`) answer its reads alone. */
  files?: { id?: string; runId?: string | null }[];
  /** They are answered once this settles. */
  filesHeld?: Promise<unknown>;
  /** The runs below those of the exchange, in one tree. */
  tree?: EnrichedRun[];
  /** The agents of every space the reader reaches; a function answers instead (a failure, a wait). */
  agents?: ListedAgent[] | (() => ListedAgent[] | Promise<ListedAgent[]>);
  /** Their list is answered once this settles. */
  agentsHeld?: Promise<unknown>;
  /** The agents the chat offers, in every space it acts in (`null`) or in the one it is limited to. */
  commands?: (spaceId: string | null) => ChatAgentCommand[];
  /** The space the chat conversation is limited to; none by default. */
  limitedTo?: string;
  /** What the reader may do in the other space, when it is not `permissions`. */
  elsewhere?: string[];
  /** The runs of the exchange cannot be read, are never answered, or are once this settles. */
  exchange?: "failed" | "held" | Promise<unknown>;
  /** The runs that cannot be read by themselves, and why; read at each read. */
  unread?: Record<string, Error>;
  /** The runs whose own read is answered once this settles. */
  held?: Record<string, Promise<unknown>>;
  /** What else its agent's detail says; a function answers instead, for the version and the name asked. */
  agent?: object | ((version?: string, name?: string) => unknown);
  /** The agents of the organization's library. */
  library?: unknown[];
  /** The parts near the screen as the page opens; all of them by default. */
  near?: readonly string[];
  /** What a transcript's stream answers; it stays open, silent, by default. */
  stream?: () => Response;
  /** What a write answers; it never does by default. */
  post?: (path: string, init: Posted) => unknown;
  /** What marking a run read changes on the server. */
  onRead?: () => void;
  /** Opened in the chat instead: the conversations its reader has, the first one on screen. */
  chat?: AgentConversationRow[];
  /** Opened in the chat on a new conversation that starts from this run. */
  startsFrom?: string;
  /** Opened in the chat on a new conversation with an agent, at the address its reader follows. */
  startsWith?: { agent: string; space?: string };
  /** The models of the organization; none by default. */
  models?: OrgModelInfo[];
  /** The chat's list, and the conversation's own read, are answered once this settles. */
  chatHeld?: Promise<unknown>;
  /** What else is said of the space `spc_a`. */
  spaces?: Parameters<typeof testSpace>[3];
}

/** A conversation of its reader's in the exchange `run_1` opened, whose last message is its run `n`. */
export const chatOn = (n: number, over: Partial<AgentConversationRow> = {}) =>
  agentConversationRow({ id: "chs_1", runId: `run_${n}`, runNumber: n, ...over });

const list = (data: unknown[]) => ({ object: "list", data, total: data.length, hasMore: false });

/**
 * Called once per file, at its head, with what `installPlainDocument` returned; `chatPage` for the
 * files that open the chat.
 */
export function runPage(container: () => HTMLElement, chatPage?: ReactNode) {
  /** What the observed parts come near the screen by, by run. */
  const watched = new Map<string, () => void>();
  class FakeIntersectionObserver {
    private ids: string[] = [];
    constructor(private readonly report: (entries: { isIntersecting: boolean }[]) => void) {}
    observe(el: { getAttribute: (name: string) => string | null }) {
      const id = el.getAttribute("id")!.replace("part-", "");
      this.ids.push(id);
      watched.set(id, () => this.report([{ isIntersecting: true }]));
    }
    disconnect() {
      for (const id of this.ids) watched.delete(id);
    }
  }

  let put: ReturnType<typeof spyOn>;
  let stream: Shown["stream"];
  let onRead: Shown["onRead"];
  /** What the chat's own routes answer. */
  let ofChat: (url: URL, method: string, body: string) => unknown = () => undefined;
  let leave = () => {};
  const streams: string[] = [];
  const slugs = orgSlugStore.getState();
  const auth = authStore.getState();
  const real = {
    fetch: globalThis.fetch,
    Request: globalThis.Request,
    IntersectionObserver: globalThis.IntersectionObserver,
  };
  beforeAll(() => {
    orgSlugStore.setState({ ids: { acme: "org_1" } });
    authStore.setState({ user: { id: "usr_me", email: "me@acme.test", emailVerified: true } });
    Object.assign(globalThis, {
      IntersectionObserver: FakeIntersectionObserver,
      Request: PageRequest,
    });
  });
  afterAll(() => {
    orgSlugStore.setState(slugs, true);
    authStore.setState(auth, true);
    Object.assign(globalThis, real);
  });
  beforeEach(() => {
    streams.length = 0;
    globalThis.fetch = (async (input: string | Request) => {
      const url = new URL(typeof input === "string" ? input : input.url, "http://localhost");
      // The storage takes every file.
      if (url.hostname === "storage.test") return new Response();
      const { pathname, searchParams } = url;
      if (pathname.endsWith("/realtime/transcript")) {
        streams.push(searchParams.get("runId")!);
        if (stream) return stream();
      }
      const [method, body] =
        typeof input === "string" ? ["GET", ""] : [input.method, await input.text()];
      const answer = await ofChat(url, method, body);
      if (answer instanceof ApiError) {
        return Response.json({ code: answer.code, detail: answer.message }, { status: 404 });
      }
      if (answer) return Response.json(answer);
      return new Promise(() => {});
    }) as unknown as typeof fetch;
    put = spyOn(client, "PUT").mockImplementation((async () => {
      onRead?.();
      return { data: {}, response: new Response() };
    }) as never);
  });
  /** As its tab closes: with what is mounted go the drafts and the uploads, which outlive it. */
  const close = () => {
    leave();
    leave = () => {};
    drafts.clear();
    uploads.clear();
  };
  afterEach(() => {
    close();
    put.mockRestore();
    globalThis.fetch = real.fetch;
  });

  /** The page of the last of `messages`, given oldest first, answered. */
  async function view(messages: EnrichedRun[], shown: Shown = {}) {
    close();
    streams.length = 0;
    put.mockClear();
    ({ stream, onRead } = shown);
    const { permissions = MEMBER, space = "spc_a", rest = "", files = [] } = shown;
    const at = shown.at ?? messages[messages.length - 1]?.id ?? "run_1";
    const reads: string[] = [];
    const writes: string[] = [];
    ofChat = async ({ pathname, searchParams }, method, body) => {
      if (pathname === "/api/orgs/org_1/chat/commands") {
        const spaceId = searchParams.get("spaceId");
        reads.push(`commands ${spaceId}`);
        return { skills: [], agents: shown.commands?.(spaceId) ?? [] };
      }
      if (shown.chat && pathname === "/api/orgs/org_1/chat/sessions") {
        await shown.chatHeld;
        return { object: "list", data: shown.chat, hasMore: false };
      }
      const [, id, rest] =
        /^\/api\/orgs\/org_1\/chat\/sessions\/(\w+)(\/.*)?$/.exec(pathname) ?? [];
      if (!id) return undefined;
      if (method === "DELETE" || method === "PATCH") {
        writes.push([method, id, body].filter(Boolean).join(" "));
        const at = shown.chat!.findIndex((one) => one.id === id);
        if (method === "DELETE") shown.chat!.splice(at, 1);
        else shown.chat![at] = { ...shown.chat![at]!, ...JSON.parse(body) };
        return {};
      }
      reads.push(`conversation ${id}${rest ?? ""}`);
      if (shown.chat) {
        await shown.chatHeld;
        return shown.chat.find((one) => one.id === id) ?? new ApiError("not_found", "gone", 404);
      }
      return {
        object: "chat_session",
        id,
        spaceId: shown.limitedTo ?? null,
        restricted: shown.limitedTo !== undefined,
        space_ids: [],
        skill_discovery: true,
        pins: [],
      };
    };
    const get = spyOn(client, "GET").mockImplementation((async (
      path: string,
      {
        params,
      }: { params: { path?: { id?: string; name?: string }; query?: Record<string, unknown> } },
    ) => {
      const id = params.path?.id ?? "";
      const { agent } = shown;
      const answer = async () => {
        if (path === "/api/orgs/{orgId}/runs" && params.query?.exchange_id) {
          reads.push("exchange");
          if (shown.exchange === "held") return new Promise(() => {});
          if (shown.exchange === "failed") throw new ApiError("forbidden", "no", 403);
          await shown.exchange;
          const fields = String(params.query.fields).split(",");
          const row = (run: EnrichedRun) =>
            Object.fromEntries(Object.entries(run).filter(([name]) => fields.includes(name)));
          return list([...messages].reverse().map(row));
        }
        if (path === "/api/orgs/{orgId}/runs" && params.query?.root_run_id) {
          reads.push(`tree ${params.query.root_run_id}`);
          return list(shown.tree ?? []);
        }
        if (path === "/api/agents" || path === "/api/orgs/{orgId}/agents") {
          reads.push("agents");
          await shown.agentsHeld;
          const { agents = [] } = shown;
          return list(typeof agents === "function" ? await agents() : agents);
        }
        if (path.endsWith("/runs/{id}")) {
          reads.push(`run ${id}`);
          await shown.held?.[id];
          if (shown.unread?.[id]) throw shown.unread[id];
          const found = messages.find((run) => run.id === id);
          if (!found) throw new ApiError("not_found", "gone", 404);
          return structuredClone({
            ...found,
            can_message: found.can_message && permissions.includes("agents:run"),
          });
        }
        if (path === "/api/runs/{id}/transcript") {
          reads.push(`transcript ${id}`);
          const held = shown.transcripts?.[id] ?? [said(`Réponse ${id.slice(4)}`)];
          return typeof held === "function" ? held() : list(held);
        }
        if (path.endsWith("/persistence")) reads.push(`persistence ${params.query?.kind}`);
        if (path === "/api/files") {
          reads.push(`files ${params.query?.runId}`);
          await shown.filesHeld;
          return list(files.filter(({ runId }) => !runId || runId === params.query?.runId));
        }
        if (path === "/api/files/{id}") return files.find((file) => file.id === id);
        if (path === "/api/packages/agents/{scope}/{name}") {
          return {
            id: "@acme/reporter",
            source: "local",
            display_name: "Rapport trimestriel",
            active: true,
            home_writable: true,
            space_ids: ["spc_a"],
            dependencies: { skills: [], integrations: [] },
            message: { required: false, attachments: false },
            input: {
              schema: { type: "object", properties: {} },
              locked_fields: [],
              in_force: { values: {}, sources: {} },
            },
            manifest: {},
            ...(typeof agent === "function"
              ? await (agent as (...asked: unknown[]) => object)(
                  params.query?.version,
                  params.path?.name,
                )
              : agent),
          };
        }
        if (path === "/api/models") return list(shown.models ?? []);
        if (path === "/api/agents/{scope}/{name}/model") {
          return { in_force: { value: { modelId: null } } };
        }
        if (path === "/api/library") {
          return { object: "library", spaces: [], packages: { agent: shown.library ?? [] } };
        }
        return list([]);
      };
      const data = await answer();
      // As long as it takes for what waits on it to be drawn.
      await Bun.sleep(2);
      return { data, response: new Response() };
    }) as never);
    const post = spyOn(client, "POST").mockImplementation((async (path: string, init: Posted) => {
      if (!shown.post) return new Promise(() => {});
      return { data: await shown.post(path, init), response: new Response() };
    }) as never);

    let address = "";
    let go: ReturnType<typeof useNavigate>;
    function Address() {
      const { pathname, search, hash } = useLocation();
      go = useNavigate();
      Object.assign(window.location, { pathname, search, hash });
      address = `${useNavigationType()} ${pathname.split("/").pop()}${hash}`;
      return null;
    }
    let waits = 0;
    /** What the route draws in place of the page while it suspends. */
    function RouteWaits() {
      waits += 1;
      return null;
    }
    const mounted = await mountNode(
      container(),
      <TooltipProvider>
        <ShellFrameProvider>
          <ShellBreadcrumb />
          <HeaderSlotOutlet slot="actions" />
          <Address />
          <Suspense fallback={<RouteWaits />}>
            <Routes>
              <Route
                path="/o/:org/s/:space/agents/:scope/:name/runs/:runId"
                element={<RunDetailPage />}
              />
              <Route path="/o/:org/s/:space/chat/:conversationId?" element={chatPage} />
            </Routes>
          </Suspense>
          <HeaderSlotOutlet slot="panel" />
        </ShellFrameProvider>
      </TooltipProvider>,
      [
        testSpace("spc_a", permissions, undefined, shown.spaces),
        testSpace("spc_b", shown.elsewhere ?? permissions),
      ],
      studioPath(
        { org: "acme", space },
        shown.startsWith
          ? chatAgentRest(shown.startsWith.agent, shown.startsWith.space ?? "spc_a", space)
          : shown.startsFrom
            ? chatStartRest(shown.startsFrom)
            : shown.chat
              ? chatRest(shown.chat[0]?.id ?? "chs_1")
              : runRest("@acme/reporter", at),
      ) + rest,
    );
    leave = () => {
      mounted.unmount();
      get.mockRestore();
      post.mockRestore();
    };
    const comeNear = (...ids: string[]) =>
      act(async () => {
        for (const id of ids) watched.get(id)?.();
      });
    const skeletons = () =>
      mounted
        .elements()
        .filter(({ attributes }) => attributes.get("class")?.includes("animate-pulse")).length;
    /**
     * Until nothing is read any more, but the `held` reads whose answer the test keeps; the most
     * skeletons it showed meanwhile.
     */
    const settle = async (held = 0) => {
      let most = 0;
      for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
        await act(() => Bun.sleep(1));
        most = Math.max(most, skeletons());
        if (!shown.near && watched.size > 0) await comeNear(...watched.keys());
        idle = mounted.queryClient.isFetching() > held ? 0 : idle + 1;
      }
      return most;
    };
    await settle();
    if (shown.near) await comeNear(...shown.near);
    await settle();
    const elements = mounted.elements;
    /** The links of the page, its header's trail left out. */
    const links = () => {
      const trail = elements().find(({ attributes }) => attributes.has("data-trail"));
      return elements().filter((at) => at.tagName === "A" && !trail?.contains(at));
    };
    const thread = () => elements().find((at) => at.attributes.get("role") === "log");
    const areas = () => elements().filter(({ tagName }) => tagName === "TEXTAREA");
    return {
      ...mounted,
      reads,
      writes,
      streams,
      settle,
      comeNear,
      address: () => address,
      /** To an address, or `-1`: Back. */
      go: (to: string | -1, state?: RunPageState) =>
        act(async () => void go(to as string, { state })),
      /** Follows the link named `words`, else the first one that says them. */
      follow: (words: string) =>
        act(async () => {
          const links = elements().filter(({ tagName }) => tagName === "A");
          const link =
            links.find((at) => nameOf(at) === words) ??
            links.find((at) => nameOf(at).includes(words))!;
          propsOf(link).onClick({ button: 0, defaultPrevented: false, preventDefault() {} });
        }),
      /** Changes what the API answers, and says it did as a run's event does. */
      moves: async (change: () => void) => {
        change();
        await act(async () => {
          await mounted.queryClient.invalidateQueries({ queryKey: runExchangeKeys.all });
          await mounted.queryClient.invalidateQueries({ queryKey: runKeys.all });
        });
        await settle();
      },
      links,
      hrefs: () => links().map(({ attributes }) => attributes.get("href")!),
      /** What the thread says. */
      said: () => thread()?.textContent ?? "",
      byTestId: (id: string) =>
        elements().filter(({ attributes }) => attributes.get("data-testid") === id),
      /** The first field to write in. */
      area: () => areas()[0],
      /** What is written in each field. */
      written: () => areas().map((area) => (propsOf(area) as unknown as { value: string }).value),
      /** Sends the first form, or the one `at`, `clicks` times at once. */
      submit: (clicks = 1, at = 0) =>
        act(async () => {
          const form = elements().filter(({ tagName }) => tagName === "FORM")[at]!;
          const { onSubmit } = propsOf(form) as unknown as { onSubmit: (event: object) => void };
          for (let click = 0; click < clicks; click += 1) onSubmit({ preventDefault() {} });
        }),
      skeletons,
      /** How many times the whole page gave way to its fallback. */
      waits: () => waits,
      parts: () => elements().filter(({ tagName }) => tagName === "ARTICLE"),
      /** The messages in the thread, in order. */
      questions: () => thread()?.textContent?.match(/Question \d/g) ?? [],
    };
  }
  return {
    view,
    /** The runs marked read since the page opened. */
    markedRead: () =>
      (put.mock.calls as unknown as [string, { params: { path: { id: string } } }][])
        .filter(([path]) => path === "/api/runs/{id}/read")
        .map(([, { params }]) => params.path.id),
  };
}
