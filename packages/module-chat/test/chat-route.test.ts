// SPDX-License-Identifier: Apache-2.0

/** One kind of conversation: the route every chat call takes, the filter that keys and names the space. */

import { describe, expect, it } from "bun:test";
import {
  chatPath,
  createTurnTransport,
  selectedOriginSpaceId,
  turnBody,
} from "../src/ui/chat-route.ts";
import {
  deleteSession,
  fetchSessionsPage,
  loadHistory,
  markSessionRead,
  orgSessionsQueryKey,
  renameSession,
  sessionQueryKey,
  sessionsQueryKey,
  sessionsSearchQueryKey,
  SESSIONS_QUERY_KEY,
  stopSession,
} from "../src/ui/sessions.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";

const headers = () => ({ "X-Org-Id": "org_1", "X-Space-Id": "spc_a", "X-Chat-Locale": "fr" });

describe("the chat's routes", () => {
  it("serves everything from the organization's base, whatever the filter", () => {
    expect(chatPath({ orgId: "org_1" })).toBe("/api/orgs/org_1/chat");
    expect(chatPath({ orgId: "org_1" }, "/sessions/chs_1")).toBe(
      "/api/orgs/org_1/chat/sessions/chs_1",
    );
  });

  it("sends every chat REST call to the organization's base", async () => {
    const request = requestAnswering(() => Response.json({ data: [], hasMore: false }));
    for (const spaceId of [null, "spc_b"]) {
      request.calls.length = 0;
      const transport = transportOver(request, spaceId, headers);

      await fetchSessionsPage(transport, "chs_9", "budget");
      await loadHistory(transport, "chs_1").catch(() => {});
      await renameSession(transport, "chs_1", "Titre");
      await deleteSession(transport, "chs_1");
      await markSessionRead(transport, "chs_1");
      await stopSession(transport, "chs_1");

      expect(request.calls.map((c) => c.path.replace(/\?.*/, ""))).toEqual([
        "/api/orgs/org_1/chat/sessions",
        "/api/orgs/org_1/chat/sessions/chs_1",
        "/api/orgs/org_1/chat/sessions/chs_1",
        "/api/orgs/org_1/chat/sessions/chs_1",
        "/api/orgs/org_1/chat/sessions/chs_1/read",
        "/api/orgs/org_1/chat/sessions/chs_1/stop",
      ]);
    }
  });
});

describe("the conversation list as a filter", () => {
  it("reads every conversation in « Tous les espaces » and those that touched the selected space otherwise", async () => {
    const request = requestAnswering(() => Response.json({ data: [], hasMore: false }));

    await fetchSessionsPage(transportOver(request, null), undefined);
    await fetchSessionsPage(transportOver(request, "spc_a"), undefined);
    await fetchSessionsPage(transportOver(request, "spc_a"), "chs_9", "budget");

    expect(request.calls.map((c) => c.path)).toEqual([
      "/api/orgs/org_1/chat/sessions",
      "/api/orgs/org_1/chat/sessions?spaceId=spc_a",
      "/api/orgs/org_1/chat/sessions?spaceId=spc_a&q=budget&startingAfter=chs_9",
    ]);
  });

  it("keys each filter apart, under the prefix the shell invalidates", () => {
    expect(sessionsQueryKey("org_1", null)).not.toEqual(sessionsQueryKey("org_1", "spc_a"));
    expect(sessionsQueryKey("org_1", "spc_a")).not.toEqual(sessionsQueryKey("org_1", "spc_b"));
    for (const key of [
      sessionsQueryKey("org_1", null),
      sessionsQueryKey("org_1", "spc_a"),
      sessionsSearchQueryKey("org_1", "spc_a", "x"),
    ]) {
      expect(key.slice(0, SESSIONS_QUERY_KEY.length)).toEqual([...SESSIONS_QUERY_KEY]);
      expect(key.slice(0, 3)).toEqual([...orgSessionsQueryKey("org_1")]);
    }
  });

  // The address can change organization without a reset of the cache: two organizations' lists
  // must never share an entry, whatever the filter.
  it("keys two organizations' lists apart, under every filter and search", () => {
    for (const spaceId of [null, "spc_a"]) {
      expect(sessionsQueryKey("org_1", spaceId)).not.toEqual(sessionsQueryKey("org_2", spaceId));
      expect(sessionsSearchQueryKey("org_1", spaceId, "x")).not.toEqual(
        sessionsSearchQueryKey("org_2", spaceId, "x"),
      );
    }
    const org2 = orgSessionsQueryKey("org_2");
    expect(sessionsQueryKey("org_1", null).slice(0, org2.length)).not.toEqual([...org2]);
  });

  it("keys an open conversation by the conversation alone, under the shell's typed-client key", () => {
    // The shell's realtime refetches this exact key on the conversation's session signal.
    expect(sessionQueryKey("org_1", "chs_1")).toEqual([
      "get",
      "/api/orgs/{orgId}/chat/sessions/{id}",
      { params: { path: { orgId: "org_1", id: "chs_1" } } },
    ]);
  });
});

describe("the origin space of a new conversation", () => {
  const acting = ["spc_a", "spc_b"];

  it("is the selected space when the chat acts there", () => {
    expect(selectedOriginSpaceId({ spaceId: "spc_b" }, acting)).toBe("spc_b");
  });

  it("is none in « Tous les espaces », in a space the chat cannot act in, and without a transport", () => {
    expect(selectedOriginSpaceId({ spaceId: null }, acting)).toBeUndefined();
    expect(selectedOriginSpaceId({ spaceId: "spc_viewer" }, acting)).toBeUndefined();
    expect(selectedOriginSpaceId(undefined, acting)).toBeUndefined();
  });

  const base = {
    body: { trigger: "submit-message" },
    id: "chs_1",
    messages: [],
    generation: {},
    inlineRunsUseChatModel: false,
    contextAllSpaces: false,
    skills: undefined,
  };

  it("asks for every space's details only while the switch is on", () => {
    expect("context_all_spaces" in turnBody({ ...base, creation: undefined })).toBe(false);
    expect(turnBody({ ...base, contextAllSpaces: true, creation: undefined })).toMatchObject({
      context_all_spaces: true,
    });
  });

  it("carries the inline-run model switch as the user set it", () => {
    expect(turnBody({ ...base, creation: undefined })).toMatchObject({
      inline_runs_use_chat_model: false,
    });
    expect(turnBody({ ...base, inlineRunsUseChatModel: true, creation: undefined })).toMatchObject({
      inline_runs_use_chat_model: true,
    });
  });

  it("rides in the body of the turn that creates the conversation, with its limit", () => {
    expect(turnBody({ ...base, creation: { spaceId: "spc_a" } })).toMatchObject({
      id: "chs_1",
      spaceId: "spc_a",
    });
    expect(turnBody({ ...base, creation: { spaceId: "spc_a", restricted: true } })).toMatchObject({
      spaceId: "spc_a",
      restricted: true,
    });
  });

  it("is absent from the body of a turn of an existing conversation", () => {
    const body = turnBody({ ...base, creation: undefined });
    expect("spaceId" in body).toBe(false);
    expect("restricted" in body).toBe(false);
  });

  it("sends the skill selection on the turn that creates the conversation only", () => {
    const skills = { skillDiscovery: false, pinnedSkills: ["@acme/a", "@acme/tone"] };
    const keys = (body: object) => Object.keys(body).filter((key) => /skill|pins/.test(key));
    expect(keys(turnBody({ ...base, creation: undefined, skills }))).toEqual([]);
    const creation = { spaceId: "spc_a", restricted: false };
    expect(keys(turnBody({ ...base, creation, skills: undefined }))).toEqual([]);
    expect(
      turnBody({ ...base, creation, skills: { skillDiscovery: true, pinnedSkills: [] } }),
    ).toMatchObject({ skill_discovery: true });
    expect(
      keys(turnBody({ ...base, creation, skills: { skillDiscovery: true, pinnedSkills: [] } })),
    ).toEqual(["skill_discovery"]);
    expect(turnBody({ ...base, creation, skills })).toMatchObject({
      skill_discovery: false,
      pins: ["@acme/a", "@acme/tone"],
    });
  });
});

describe("the turn transport's stream reports", () => {
  const SSE = { "content-type": "text/event-stream" };

  /** A turn transport over a `fetch` answering with `respond`, and what it reported. */
  async function over<T>(
    respond: (request: Request) => Response,
    run: (transport: ReturnType<typeof createTurnTransport>) => Promise<T>,
  ) {
    const events: unknown[] = [];
    const requests: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(new URL(String(input), "http://chat.test"), init);
      requests.push(`${request.method} ${new URL(request.url).pathname}`);
      return respond(request);
    }) as typeof fetch;
    try {
      const transport = createTurnTransport({
        getTransport: () =>
          transportOver(
            requestAnswering(() => new Response()),
            null,
            headers,
          ),
        headers,
        body: ({ id, messages }) => ({ id, messages }),
        observer: {
          opened: () => events.push("opened"),
          reconnected: (hasStream) => events.push(`reconnected:${hasStream}`),
          settled: () => events.push("settled"),
        },
      });
      const result = await run(transport).catch((err: unknown) => err as T);
      return { result, events, requests };
    } finally {
      globalThis.fetch = realFetch;
    }
  }

  const send = (transport: ReturnType<typeof createTurnTransport>) =>
    transport.sendMessages({
      chatId: "chs_1",
      messages: [],
      abortSignal: undefined,
      trigger: "submit-message",
      messageId: undefined,
    });
  const reconnect = (transport: ReturnType<typeof createTurnTransport>) =>
    transport.reconnectToStream({ chatId: "chs_1" });

  it("reports a send once the server answered it with a stream", async () => {
    const { events, requests } = await over(() => new Response("", { headers: SSE }), send);
    expect(requests).toEqual(["POST /api/orgs/org_1/chat"]);
    expect(events).toEqual(["opened"]);
  });

  it("reports nothing for a send the server refused or never received", async () => {
    const refused = await over(() => new Response("busy", { status: 409 }), send);
    expect(refused.result).toBeInstanceOf(Error);
    expect(refused.events).toEqual([]);

    const offline = await over(() => {
      throw new TypeError("Failed to fetch");
    }, send);
    expect(offline.result).toBeInstanceOf(TypeError);
    expect(offline.events).toEqual([]);
  });

  it("tells a reconnect that found the turn's stream from one that found nothing generating", async () => {
    const live = await over(() => new Response("", { headers: SSE }), reconnect);
    expect(live.requests).toEqual(["GET /api/orgs/org_1/chat/sessions/chs_1/stream"]);
    expect(live.events).toEqual(["reconnected:true"]);

    const idle = await over(() => new Response(null, { status: 204 }), reconnect);
    expect(idle.result).toBeNull();
    expect(idle.events).toEqual(["reconnected:false"]);
  });

  /** Read the stream a send or a reconnect answered with to its end. */
  const drain = async (stream: ReadableStream<unknown> | null) => {
    for await (const _chunk of stream!) void _chunk;
  };
  const frames = (...chunks: object[]) =>
    new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
      headers: SSE,
    });

  it("reports the turn's end only for a stream that carried it", async () => {
    const ended = await over(
      () => frames({ type: "start" }, { type: "finish" }),
      (transport) => send(transport).then(drain),
    );
    expect(ended.events).toEqual(["opened", "settled"]);

    const failed = await over(
      () => frames({ type: "start" }, { type: "error", errorText: "boom" }),
      (transport) => reconnect(transport).then(drain),
    );
    expect(failed.events).toEqual(["reconnected:true", "settled"]);

    // Closed by a hop in between, cleanly, before the server ended the turn.
    const cut = await over(
      () => frames({ type: "start" }, { type: "text-start", id: "t" }),
      (transport) => send(transport).then(drain),
    );
    expect(cut.events).toEqual(["opened"]);
  });

  it("reports nothing for a reconnect that did not go through", async () => {
    const offline = await over(() => {
      throw new TypeError("Failed to fetch");
    }, reconnect);
    expect(offline.events).toEqual([]);
  });
});
