// SPDX-License-Identifier: Apache-2.0

/**
 * The files the chat's replies open are the context panel's list: one read for both, asked once a
 * reply needs it by a reader who reads files, and read again when a run ends.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter } from "react-router";
import { RouterProvider } from "react-router/dom";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { container } from "../../../../../packages/ui/test/dom-shim.ts";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  // What react-dom's client reads of a window (`container`).
  document: container().ownerDocument,
  HTMLIFrameElement: class {},
});

const { client } = await import("../../api/client.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { queryClient: appClient } = await import("../../lib/query-client.ts");
const { createBroadInvalidator, handleSSEMessage } =
  await import("../../hooks/use-global-run-sync.ts");
const { i18nReady } = await import("../../i18n.ts");
const { fileFixture } = await import("../../test/render.tsx");
const { memberSpaceClient, testSpace } = await import("../../test/space-context.ts");
const { useConversationFiles, useReplyFiles } = await import("./use-conversation-lists.ts");

await i18nReady;

const globals = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeAll(() => {
  globals.IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  delete globals.IS_REACT_ACT_ENVIRONMENT;
});

const FILES = "/api/orgs/{orgId}/files";
const READER = testSpace("spc_a", ["chat:read", "files:read"]);

let rows: ReturnType<typeof fileFixture>[];
let get: ReturnType<typeof spyOn>;
let unmount = async () => {};
const slugs = orgSlugStore.getState();
beforeEach(() => {
  rows = [fileFixture({ name: "report.md", spaceId: "spc_b" })];
  orgSlugStore.setState({ ids: { acme: "org_1" } });
  get = spyOn(client, "GET").mockImplementation((async (path: string) => ({
    // A fresh body per answer, as the wire gives.
    data: path === FILES ? structuredClone({ object: "list", data: rows, hasMore: false }) : {},
    response: new Response(),
  })) as never);
});
afterEach(async () => {
  await unmount();
  get.mockRestore();
  orgSlugStore.setState(slugs);
});

const asked = () => get.mock.calls.filter(([path]: unknown[]) => path === FILES);
const settle = () => act(() => Bun.sleep(10));

/** The chat's read, beside the panel's own (`panel`: open), at a space's address. */
async function open({ active = true, spaces = [READER] as (typeof READER)[] } = {}) {
  const qc: QueryClient = memberSpaceClient(spaces);
  qc.setDefaultOptions(appClient.getDefaultOptions());
  const seen: ReturnType<typeof useReplyFiles>[] = [];
  let openPanel = () => {};
  function Probe() {
    const [panel, setPanel] = useState(false);
    openPanel = () => setPanel(true);
    seen.push(useReplyFiles("chs_1", active));
    useConversationFiles("chs_1", panel);
    return null;
  }
  const router = createMemoryRouter([{ path: "*", element: <Probe /> }], {
    initialEntries: ["/o/acme/s/spc_a/chat/chs_1"],
  });
  const root = createRoot(container());
  unmount = () => act(async () => root.unmount());
  await act(async () =>
    root.render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  );
  await settle();
  return {
    qc,
    files: () => seen[seen.length - 1],
    openPanel: async () => {
      await act(async () => openPanel());
      await settle();
    },
  };
}

describe("the files a reply opens", () => {
  it("are the conversation's in every space, asked once for the replies and the open panel", async () => {
    const chat = await open();
    expect(chat.files()?.map((file) => [file.name, file.spaceId])).toEqual([
      ["report.md", "spc_b"],
    ]);
    await chat.openPanel();
    expect(asked()).toHaveLength(1);
    expect(asked()[0]![1]).toMatchObject({
      params: { path: { orgId: "org_1" }, query: { context_chat_session_id: "chs_1" } },
    });
  });

  it("are not asked before the assistant wrote", async () => {
    const chat = await open({ active: false });
    expect(chat.files()).toEqual([]);
    expect(asked()).toHaveLength(0);
  });

  it("are not asked for a reader who reads files in no space, who opens none", async () => {
    const chat = await open({ spaces: [testSpace("spc_a", ["chat:read", "runs:read"])] });
    expect(chat.files()).toBeNull();
    expect(asked()).toHaveLength(0);
  });

  it("are read again when a run ends: a new file joins them, an unchanged list stays the same one", async () => {
    const { qc, files } = await open();
    const broad = createBroadInvalidator(() => qc);
    const runEnds = async () => {
      const frame = {
        operation: "UPDATE",
        id: "run_1",
        packageId: "@acme/agent",
        status: "success",
        userId: "u_1",
        endUserId: null,
        orgId: "org_1",
        spaceId: "spc_b",
        scheduleId: null,
        error: null,
        modelError: null,
        startedAt: null,
        completedAt: null,
        duration: null,
      };
      await act(async () => handleSSEMessage(qc, broad, "org_1", JSON.stringify(frame)));
      await settle();
    };
    const before = files();
    await runEnds();
    expect(asked()).toHaveLength(2);
    expect(files()).toBe(before);
    rows = [fileFixture({ name: "synthese.md" }), ...rows];
    await runEnds();
    expect(files()?.map((file) => file.name)).toEqual(["synthese.md", "report.md"]);
    broad.dispose();
  });
});
