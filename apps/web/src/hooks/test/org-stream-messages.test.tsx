// SPDX-License-Identifier: Apache-2.0

/** The organization stream mounted for real: what a conversation's frame reads again. */

import { expect, it, spyOn } from "bun:test";
import { act } from "react";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({ __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] } });

const { paginatedRunsKeys, runConversationKeys, runKeys } = await import("../../lib/query-keys.ts");
const { inAcme, mountNode } = await import("../../test/mount-node.tsx");
const { makeRun } = await import("../../test/run-fixture.ts");
const { testSpace } = await import("../../test/space-context.ts");
const { useGlobalRunSync } = await import("../use-global-run-sync.ts");

inAcme(container);

function Sync() {
  useGlobalRunSync();
  return null;
}

it("reads the lists again once a conversation changed, and the runs whose question it may answer", async () => {
  const frame = 'event: chat_session_update\ndata: {"id":"chs_1"}\n\n';
  const seeded = Promise.withResolvers<void>();
  const stream = spyOn(globalThis, "fetch").mockImplementation(
    (async () =>
      new Response(
        new ReadableStream({
          start: (controller) =>
            void seeded.promise.then(() => controller.enqueue(new TextEncoder().encode(frame))),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )) as never,
  );
  const { queryClient, unmount } = await mountNode(container(), <Sync />, [
    testSpace("spc_a", ["chat:read", "chat:write", "mcp:read", "runs:read"], "A"),
  ]);
  try {
    const list = (org: string) => [...paginatedRunsKeys.inSpace(org, "spc_a"), { messages: true }];
    const held: [readonly unknown[], unknown, boolean][] = [
      [list("org_1"), { data: [] }, true],
      [list("org_2"), { data: [] }, false],
      [runConversationKeys.of("org_1", "run_1"), [], true],
      [runKeys.detail("org_1", "spc_b", "run_1"), makeRun(), true],
    ];
    for (const [key, data] of held) queryClient.setQueryData(key, data);
    seeded.resolve();
    const stale = () => held.map(([key]) => queryClient.getQueryState(key)!.isInvalidated);
    for (let tries = 0; tries < 30 && !stale()[0]; tries++) await act(() => Bun.sleep(100));
    expect(stale()).toEqual(held.map(([, , moved]) => moved));
  } finally {
    await unmount();
    stream.mockRestore();
  }
});
