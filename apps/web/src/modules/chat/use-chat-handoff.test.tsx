// SPDX-License-Identifier: Apache-2.0

/** The agent handed to a new conversation is handed once, and that conversation stays the same one. */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, useParams } from "react-router";
import { RouterProvider } from "react-router/dom";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { chatHandoffState, type ChatHandoff } from "../../lib/creation-handoff.ts";
import { useChatHandoff } from "./use-chat-handoff.ts";

const container = installPlainDocument();
const AGENT = { packageId: "@acme/reporter", spaceId: "spc_a" };
const HANDED = { pathname: "/chat", state: chatHandoffState({ agent: AGENT, draft: "Bonjour" }) };

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

async function open(entry: string | { pathname: string; state: unknown }) {
  const seen: ChatHandoff[] = [];
  function Probe() {
    seen.push(useChatHandoff(useParams().id));
    return null;
  }
  const router = createMemoryRouter([{ path: "/chat/:id?", element: <Probe /> }], {
    initialEntries: [entry],
  });
  root = createRoot(container());
  await act(async () => root!.render(<RouterProvider router={router} />));
  return {
    router,
    seen,
    now: () => seen[seen.length - 1]!,
    go: (...to: Parameters<typeof router.navigate>) => act(async () => router.navigate(...to)),
  };
}

describe("useChatHandoff", () => {
  it("hands the agent over, out of the history entry, to one and the same conversation", async () => {
    const page = await open(HANDED);
    expect(page.now().agent).toEqual(AGENT);
    expect(page.now().draft).toBe("Bonjour");
    expect(new Set(page.seen.map((handoff) => handoff.newChatKey)).size).toBe(1);
    expect(JSON.stringify(page.router.state.location.state)).not.toContain("@acme/reporter");
  });

  it("hands nothing after a reload", async () => {
    const { router } = await open(HANDED);
    const { state } = router.state.location;
    await act(async () => root!.unmount());
    expect((await open({ pathname: "/chat", state })).now().agent).toBeUndefined();
  });

  it("hands nothing to a second conversation, nor when « back » returns to the first", async () => {
    const page = await open(HANDED);
    const first = page.now().newChatKey;
    await page.go("/chat");
    expect(page.now().agent).toBeUndefined();
    expect(page.now().newChatKey).not.toBe(first);
    await page.go(-1 as never);
    expect(page.now().newChatKey).toBe(first);
    expect(page.now().agent).toBeUndefined();
  });

  it("hands nothing once back from a stored conversation", async () => {
    const page = await open(HANDED);
    await page.go("/chat/chs_1");
    expect(page.now().agent).toBeUndefined();
    await page.go(-1 as never);
    expect(page.now().agent).toBeUndefined();
  });

  it("hands a second agent to a second conversation", async () => {
    const page = await open(HANDED);
    const other = { packageId: "@acme/other", spaceId: "spc_b" };
    await page.go("/chat", { state: chatHandoffState({ agent: other }) });
    expect(page.now().agent).toEqual(other);
  });
});
