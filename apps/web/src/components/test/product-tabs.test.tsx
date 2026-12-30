// SPDX-License-Identifier: Apache-2.0

/**
 * The products toggle: it draws nothing when only one product remains (one choice is no choice),
 * and offers the Chat tab in the page's scope where the chat may act (the acting set): under
 * « Tous les espaces » where some space opens it, in a space where that space does.
 */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import { chatRest, type StudioRest } from "../../lib/addresses.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
});

const { ProductTabs } = await import("../product-tabs.tsx");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");

/** The toggle standing in spc_a over `spaces`, the chat module loaded unless `chat: false`. */
function productTabs(
  spaces: ReturnType<typeof testSpace>[],
  {
    overview = false,
    chat = true,
    rest,
    seed,
  }: {
    overview?: boolean;
    chat?: boolean;
    rest?: StudioRest;
    seed?: (queryClient: QueryClient) => void;
  } = {},
): string {
  const config = window.__APP_CONFIG__;
  window.__APP_CONFIG__ = { ...config, features: { ...config.features, chat } };
  const queryClient = memberSpaceClient(spaces);
  seed?.(queryClient);
  try {
    return renderInSpace(<ProductTabs />, {
      queryClient,
      spanning: overview,
      readSpace: false,
      rest,
    });
  } finally {
    window.__APP_CONFIG__ = config;
  }
}

const space = (id: string, permissions: string[], studio = true) =>
  testSpace(id, permissions, id, { studio });

/**
 * A loaded conversation list of `unread` conversations with the assistant, `chs_0` onwards, each with
 * an unread reply, after `withAgents` ones with an agent, unread too.
 */
const unreadList = (unread: number, { withAgents = 0 } = {}) => ({
  pages: [
    {
      data: [
        ...Array.from({ length: withAgents }, (_, i) => ({
          object: "agent_conversation",
          id: `run_${i}`,
          unread: true,
        })),
        ...Array.from({ length: unread }, (_, i) => ({
          object: "chat_session",
          id: `chs_${i}`,
          unread: true,
        })),
      ],
      hasMore: false,
    },
  ],
  pageParams: [undefined],
});

describe("the products toggle", () => {
  it("is not drawn with the Studio alone (the chat module off)", () => {
    // No space to enter: the permission set is the org's, and the toggle answers at once.
    expect(productTabs([], { chat: false })).toBe("");
  });

  it("draws the Chat tab in the page's scope, where it opens and the chat may act", () => {
    const OTHER_ACTING = ["runs:read", "chat:read", "chat:write", "mcp:read"];
    // Two spaces reading runs offer « Tous les espaces »; the other one is where the chat acts.
    const tabs = (
      overview: boolean,
      workingPermissions: string[],
      seedUnread = false,
      otherPermissions = OTHER_ACTING,
    ) =>
      productTabs([space("spc_a", workingPermissions), space("spc_b", otherPermissions)], {
        overview,
        seed: (queryClient) => {
          if (!seedUnread) return;
          // The selected space's list holds one unread reply, « Tous les espaces »'s three.
          queryClient.setQueryData(["chat", "sessions", "org_1", "spc_a"], unreadList(1));
          queryClient.setQueryData(["chat", "sessions", "org_1", null], unreadList(3));
        },
      });
    const chatter = OTHER_ACTING;
    const inSpace = 'href="/o/acme/s/spc_a/chat"';
    const inAll = 'href="/o/acme/s/all/chat"';
    // The chat leads the row; both tabs keep the scope, the Studio's on its dashboard.
    const row = tabs(false, chatter);
    expect(row).toContain(inSpace);
    expect(row.indexOf(inSpace)).toBeLessThan(row.indexOf('href="/o/acme/s/spc_a/dashboard"'));
    const all = tabs(true, chatter);
    expect(all).toContain(inAll);
    expect(all.indexOf(inAll)).toBeLessThan(all.indexOf('href="/o/acme/s/all/dashboard"'));
    // A thumb: the toggle is 40 px tall below md.
    expect(row).toContain("desktop-pointer:h-7");
    // The working space opens no chat: offered under « Tous les espaces », where another space
    // opens it and acts, not in that space.
    expect(tabs(true, ["runs:read"])).toContain(inAll);
    expect(tabs(false, ["runs:read"])).not.toContain("/chat");
    // Another space opens the chat but the chat cannot act in it (no `mcp:read`): nothing to write.
    const readOnlyElsewhere = ["runs:read", "chat:read", "chat:write"];
    expect(tabs(true, ["runs:read"], false, readOnlyElsewhere)).not.toContain("/chat");

    // Under « Tous les espaces » its badge counts every conversation: three unread, which the
    // space's filter never sees.
    const inMode = tabs(true, chatter, true);
    expect(inMode).toContain('aria-label="3 conversations non lues"');
    // In a space it counts that space's list: one.
    const outOfMode = tabs(false, chatter, true);
    expect(outOfMode).toContain('aria-label="1 conversation non lue"');
    expect(outOfMode).not.toContain("3 conversations non lues");
  });

  it("marks the Studio on « Mon assistant », and the chat on a conversation", () => {
    const spaces = [space("spc_a", ["runs:read", "chat:read", "chat:write", "mcp:read"])];
    const marked = (rest: StudioRest) =>
      productTabs(spaces, { rest }).match(/<a[^>]*aria-current="page"[^>]*>/g);
    expect(marked("assistant")).toEqual([expect.stringContaining("/s/spc_a/dashboard")]);
    expect(marked("chat")).toEqual([expect.stringContaining("/s/spc_a/chat")]);
  });

  it("keeps the unread count on the Chat tab in the chat, less the open conversation", () => {
    const spaces = [space("spc_a", ["runs:read", "chat:read", "chat:write", "mcp:read"])];
    const tabs = (rest: StudioRest, unread = 2) =>
      productTabs(spaces, {
        rest,
        seed: (queryClient) =>
          queryClient.setQueryData(["chat", "sessions", "org_1", "spc_a"], unreadList(unread)),
      });
    expect(tabs("chat")).toContain('aria-label="2 conversations non lues"');
    expect(tabs(chatRest("chs_0"))).toContain('aria-label="1 conversation non lue"');
    // The open conversation is the only unread one: no badge at all.
    expect(tabs(chatRest("chs_0"), 1)).not.toContain("non lue");
  });

  it("counts the conversations with the assistant alone: an agent's is a run, counted in the Studio", () => {
    const spaces = [space("spc_a", ["runs:read", "chat:read", "chat:write", "mcp:read"])];
    const tabs = (unread: number) =>
      productTabs(spaces, {
        seed: (queryClient) =>
          queryClient.setQueryData(
            ["chat", "sessions", "org_1", "spc_a"],
            unreadList(unread, { withAgents: 3 }),
          ),
      });
    expect(tabs(2)).toContain('aria-label="2 conversations non lues"');
    expect(tabs(0)).not.toContain("non lue");
  });

  it("offers who may only read the chat its tab for any conversation, with the assistant or an agent", () => {
    const reader = [space("spc_a", ["runs:read", "chat:read"])];
    const offered = (list: object) =>
      productTabs(reader, {
        seed: (queryClient) =>
          queryClient.setQueryData(["chat", "sessions", "org_1", "spc_a"], list),
      }).includes("/chat");
    expect(offered(unreadList(1))).toBe(true);
    expect(offered(unreadList(0, { withAgents: 1 }))).toBe(true);
    expect(offered(unreadList(0))).toBe(false);
  });

  it("is not drawn for a role without the Studio: the chat is its one product", () => {
    // Every space withholding the Studio: the Studio tab goes, and a toggle of one is not drawn.
    const chatOnly = ["runs:read", "chat:read", "chat:write", "mcp:read", "agents:run"];
    const spaces = ["spc_a", "spc_b"].map((id) => space(id, chatOnly, false));
    expect(productTabs(spaces)).toBe("");
    expect(productTabs(spaces, { overview: true })).toBe("");
  });
});
