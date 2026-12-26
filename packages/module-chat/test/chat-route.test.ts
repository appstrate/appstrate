// SPDX-License-Identifier: Apache-2.0

/** One kind of conversation: the route every chat call takes, the filter that keys and names the space. */

import { describe, expect, it } from "bun:test";
import type { AppendMessage } from "@assistant-ui/react";
import {
  chatPath,
  selectedOriginSpaceId,
  submittedTurnOf,
  turnBody,
} from "../src/ui/chat-route.ts";
import { serializeDirective } from "@appstrate/shared-types/chat/directives";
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
    id: "chs_1",
    content: {
      message: {
        id: "msg_1",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "hi" }],
      },
    },
    headTurnId: null,
    model: {},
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
    const creation = { spaceId: "spc_a" };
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

describe("the body of a turn", () => {
  const message = {
    id: "msg_1",
    role: "user" as const,
    parts: [{ type: "text" as const, text: "hi" }],
  };
  const base = {
    id: "chs_1",
    content: { message },
    headTurnId: "trn_4",
    model: { generation: { temperature: 0.2 } },
    inlineRunsUseChatModel: false,
    contextAllSpaces: false,
    skills: undefined,
    creation: undefined,
  };

  it("carries the conversation, the new message and the settings it changes", () => {
    expect(turnBody(base)).toEqual({
      id: "chs_1",
      message,
      head_turn_id: "trn_4",
      generation: { temperature: 0.2 },
      inline_runs_use_chat_model: false,
    });
  });

  it("names no message before the first one", () => {
    expect("head_turn_id" in turnBody({ ...base, headTurnId: null })).toBe(false);
  });

  it("says again, edits or answers with what each needs and nothing more", () => {
    const settings = turnBody({ ...base, content: {} });
    const answer = { turn_id: "trn_1", call_id: "call_1", skipped: true as const };
    for (const content of [
      { replaces_turn_id: "trn_2" },
      { message, replaces_turn_id: "trn_2" },
      { answer },
      { answer, replaces_turn_id: "trn_2" },
    ]) {
      expect(turnBody({ ...base, content })).toEqual({ ...settings, ...content });
    }
  });

  it("says nothing of a model the message does not change", () => {
    const body = turnBody({ ...base, model: {} });
    expect("modelId" in body).toBe(false);
    expect("generation" in body).toBe(false);
    expect(turnBody({ ...base, model: { model_id: "mdl_opus" } })).toMatchObject({
      modelId: "mdl_opus",
    });
  });
});

describe("the turn an appended message sends", () => {
  /** What the composer, a connect card or a retry hands `onNew`. */
  const append = (fields: Partial<AppendMessage>): AppendMessage =>
    ({ role: "user", content: [], ...fields }) as unknown as AppendMessage;

  it("sends its text, and shows it as its stored entry will hold it", () => {
    expect(
      submittedTurnOf(append({ content: [{ type: "text", text: "Bonjour" }] }), "msg_1"),
    ).toEqual({
      message: { id: "msg_1", role: "user", parts: [{ type: "text", text: "Bonjour" }] },
      parts: [{ type: "text", content: "Bonjour" }],
    });
  });

  it("sends each attachment's file after the text", () => {
    const turn = submittedTurnOf(
      append({
        content: [{ type: "text", text: "Voici" }],
        attachments: [
          {
            id: "att_1",
            type: "document",
            name: "plan.pdf",
            contentType: "application/pdf",
            status: { type: "complete" },
            content: [
              {
                type: "file",
                data: "upload://upl_1",
                mimeType: "application/pdf",
                filename: "plan.pdf",
              },
            ],
          },
          {
            id: "att_2",
            type: "image",
            name: "x",
            contentType: "image/png",
            status: { type: "complete" },
            content: [{ type: "file", data: "appfile://fil_2", mimeType: "image/png" }],
          },
        ] as AppendMessage["attachments"],
      }),
      "msg_1",
    );
    expect(turn.message.parts).toEqual([
      { type: "text", text: "Voici" },
      { type: "file", url: "upload://upl_1", mediaType: "application/pdf", filename: "plan.pdf" },
      { type: "file", url: "appfile://fil_2", mediaType: "image/png" },
    ]);
    expect(turn.parts).toEqual([
      { type: "text", content: "Voici" },
      { type: "file", uri: "upload://upl_1", mime_type: "application/pdf", name: "plan.pdf" },
      { type: "file", uri: "appfile://fil_2", mime_type: "image/png" },
    ]);
  });

  it("launches the agent its text names, shown as the launch its entry will hold", () => {
    const text = `${serializeDirective({ type: "agent", label: "Tri", id: "run-tri" })} go`;
    const turn = submittedTurnOf(append({ content: [{ type: "text", text }] }), "msg_1");
    expect(turn.message.parts).toEqual([
      { type: "text", text },
      { type: "data-agent-prompt", data: { name: "run-tri", title: "Tri" } },
    ]);
    expect(turn.parts[1]).toEqual({
      type: "agent_launch",
      name: "run-tri",
      title: "Tri",
      instructions: "",
    });
  });

  it("carries the resume a connect card's message names, sent and shown", () => {
    const resume = { packageId: "@appstrate/gmail", name: "Gmail", icon: "lucide:mail" };
    const turn = submittedTurnOf(
      append({
        content: [{ type: "text", text: "Gmail connecté" }],
        metadata: { custom: { appstrate: { resume } } },
      }),
      "msg_1",
    );
    expect(turn.message.metadata).toEqual({ appstrate: { resume } });
    expect(turn.parts).toEqual([
      { type: "text", content: "Gmail connecté" },
      {
        type: "integration_resumed",
        packageId: "@appstrate/gmail",
        name: "Gmail",
        icon: "lucide:mail",
      },
    ]);
  });

  it("sends no resume the card's metadata does not name, or names wrongly", () => {
    for (const custom of [{}, { appstrate: { resume: { packageId: 1 } } }, { other: true }]) {
      const turn = submittedTurnOf(
        append({ content: [{ type: "text", text: "x" }], metadata: { custom } }),
        "msg_1",
      );
      expect("metadata" in turn.message).toBe(false);
      expect(turn.parts).toEqual([{ type: "text", content: "x" }]);
    }
  });
});
