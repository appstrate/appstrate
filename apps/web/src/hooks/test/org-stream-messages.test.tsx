// SPDX-License-Identifier: Apache-2.0

/** The organization stream mounted for real: what a conversation's frame reads again. */

import { afterAll, beforeAll, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({ __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] } });

const { paginatedRunsKeys } = await import("../../lib/query-keys.ts");
const { orgSlugStore } = await import("../../lib/request-scope.ts");
const { mountNode } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const { useGlobalRunSync } = await import("../use-global-run-sync.ts");

const slugs = orgSlugStore.getState();
beforeAll(() => orgSlugStore.setState({ ids: { acme: "org_1" } }));
afterAll(() => orgSlugStore.setState(slugs, true));

function Sync() {
  useGlobalRunSync();
  return null;
}

it("reads the lists of messages again once a conversation changed", async () => {
  const frame = 'event: chat_session_update\ndata: {"id":"chs_1"}\n\n';
  const stream = spyOn(globalThis, "fetch").mockImplementation(
    (async () =>
      new Response(
        new ReadableStream({
          start: (controller) => controller.enqueue(new TextEncoder().encode(frame)),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )) as never,
  );
  const { queryClient, unmount } = await mountNode(container(), <Sync />, [
    testSpace("spc_a", ["chat:read", "chat:write", "mcp:read", "runs:read"], "A"),
  ]);
  try {
    const [family, org] = paginatedRunsKeys.inOrg("org_1");
    const lists = [true, false].map((messages) => [family, org, "spc_a", { messages }]);
    for (const key of lists) queryClient.setQueryData(key, { data: [] });
    const stale = () => lists.map((key) => queryClient.getQueryState(key)!.isInvalidated);
    for (let tries = 0; tries < 30 && !stale()[0]; tries++) await act(() => Bun.sleep(100));
    expect(stale()).toEqual([true, false]);
  } finally {
    await unmount();
    stream.mockRestore();
  }
});
