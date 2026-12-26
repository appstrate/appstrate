// SPDX-License-Identifier: Apache-2.0

// What a write to runs leaves stale: read off the cache, whatever filter shape reached it.

import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { installSpaStorage } from "../../test/fake-storage.ts";

installSpaStorage();

const { toast } = await import("sonner");
const { client } = await import("../../api/client.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { paginatedRunsKeys, runConversationKeys, runTreeKeys, scheduleKeys } =
  await import("../../lib/query-keys.ts");
const { memberSpaceClient, renderInSpace, testSpace } = await import("../../test/space-context.ts");
const { useMarkRunRead } = await import("../use-run-reads.ts");
const { useCancelRun, useDeleteAgentRuns } = await import("../use-mutations.ts");

await i18nReady;
await i18n.changeLanguage("fr");

const stubs = (["POST", "PUT", "DELETE"] as const).map((method) =>
  spyOn(client, method).mockResolvedValue({ data: {}, response: new Response() }),
);
afterAll(() => stubs.forEach((stub) => stub.mockRestore()));

const KEYS = {
  list: paginatedRunsKeys.inSpace("org_1", "spc_a"),
  tree: runTreeKeys.of("org_1", "run_root"),
  conversation: runConversationKeys.of("org_1", "run_root"),
  schedules: scheduleKeys.list("org_1", "spc_a"),
};

/** Runs one mutation hook's `mutateAsync(vars)`, then names the seeded reads it left stale. */
async function staleAfter<V>(
  use: () => { mutateAsync: (vars: V) => Promise<unknown> },
  vars: V,
): Promise<string[]> {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read"])]);
  for (const key of Object.values(KEYS)) queryClient.setQueryData(key, []);
  let mutation!: ReturnType<typeof use>;
  function Probe() {
    mutation = use();
    return null;
  }
  renderInSpace(<Probe />, { spanning: false, queryClient });
  await mutation.mutateAsync(vars);
  return Object.entries(KEYS)
    .filter(([, key]) => queryClient.getQueryState(key)?.isInvalidated)
    .map(([name]) => name);
}

describe("a write to runs refreshes the lists, the trees and the conversations", () => {
  it("on a cancellation", async () => {
    expect(await staleAfter(useCancelRun, { id: "run_c" })).toEqual([
      "list",
      "tree",
      "conversation",
    ]);
  });

  it("on the deletion of an agent's runs", async () => {
    const use = () => useDeleteAgentRuns("@acme/reporter");
    expect(await staleAfter(use, "spc_a")).toEqual(["list", "tree", "conversation"]);
  });

  it("on a run marked read, whose earlier messages are read with it", async () => {
    const vars = { params: { path: { id: "run_c" } } };
    expect(await staleAfter(useMarkRunRead, vars)).toEqual(["list", "conversation", "schedules"]);
  });
});

describe("the deletion of an assistant's runs", () => {
  it("says how many messages stay with their conversations, and nothing when none does", async () => {
    const said = spyOn(toast, "success");
    const use = () => useDeleteAgentRuns("@acme/assistant");
    try {
      for (const messages_kept of [0, 3]) {
        spyOn(client, "DELETE").mockResolvedValue({
          data: { deleted_count: 2, messages_kept },
          response: new Response(),
        });
        await staleAfter(use, "spc_a");
      }
      expect(said.mock.calls).toEqual([
        ["Runs supprimés. 3 messages du chat sont conservés avec leurs conversations."],
      ]);
    } finally {
      said.mockRestore();
    }
  });
});
