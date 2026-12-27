// SPDX-License-Identifier: Apache-2.0

/** What each write to the reader's assistant sends, and what a refusal of it does. */

import { beforeEach, describe, expect, it, spyOn } from "bun:test";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({ __APP_CONFIG__: { features: { chat: true }, trustedOrigins: [] } });

const { toast } = await import("sonner");
const { client } = await import("../../api/client.ts");
const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { inAcme } = await import("../../test/mount-node.tsx");
const { testSpace } = await import("../../test/space-context.ts");
const {
  assistantKey,
  assistantMemoriesKey,
  useAnswerProposal,
  useAssistant,
  useAssistantModel,
  useClearAssistantMemories,
  useDeleteAssistant,
  useDeleteAssistantMemory,
  useUpdateAssistant,
} = await import("../use-assistant.ts");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "common"]);

const ASSISTANT = "/api/orgs/{orgId}/assistant";
const answer = (data: unknown, etag = '"1"') => ({
  data,
  response: new Response(null, { headers: { ETag: etag } }),
});
let sent: [method: string, path: string, init: Record<string, unknown>][];
let refusal: Error | null;
/** The reader has one. */
let exists: boolean;
let version: number;
let reads: number;
const { mount, unmount, spies } = inAcme(container);
let said: ReturnType<typeof spyOn>;

beforeEach(() => {
  sent = [];
  refusal = null;
  exists = true;
  version = 1;
  reads = 0;
  said = spyOn(toast, "error").mockImplementation((() => 1) as never);
  spies.push(
    said,
    spyOn(client, "GET").mockImplementation((async (path: string) => {
      if (path !== ASSISTANT) return answer({ data: [] });
      reads += 1;
      if (!exists) throw new ApiError("not_found", "none", 404);
      return answer({ id: "@acme/mine", spaceId: "spc_me", memory_enabled: true }, `"${version}"`);
    }) as never),
    ...(["POST", "PATCH", "DELETE"] as const).map((method) =>
      spyOn(client, method).mockImplementation((async (path: string, init: never) => {
        sent.push([method, path, init]);
        if (refusal) throw refusal;
        version += 1;
        return answer({ id: "@acme/mine", spaceId: "spc_me" }, `"${version}"`);
      }) as never),
    ),
  );
});

async function use<T>(hook: () => T) {
  let current!: T;
  function Probe() {
    useAssistant();
    current = hook();
    return null;
  }
  const mine = testSpace("spc_me", ["chat:write", "chat:read", "mcp:read"]);
  const spaces = [{ ...mine, personal: true }];
  return { ...(await mount(<Probe />, spaces, "/o/acme/s/all/assistant")), current: () => current };
}

describe("who has no assistant yet", () => {
  it("opens the chat on the organization's model, and creates none", async () => {
    exists = false;
    const { current } = await use(useAssistantModel);
    expect(current()).toBeNull();
    expect(reads).toBe(1);
    expect(sent).toEqual([]);
  });
});

describe("a change to the assistant", () => {
  it("goes over the version read, the next one over the version it left", async () => {
    const { current, settle } = await use(useUpdateAssistant);
    current().mutate({ memory_enabled: false });
    current().mutate({ skills: ["@acme/veille"] });
    await settle();
    const versions = sent.map(([, , init]) => (init.params as { header: object }).header);
    expect(versions).toEqual([{ "If-Match": '"1"' }, { "If-Match": '"2"' }]);
    expect(sent.map(([, , init]) => init.body)).toEqual([
      { memory_enabled: false },
      { skills: ["@acme/veille"] },
    ]);
    expect(reads).toBe(1);
  });

  it("refused because it changed elsewhere reads it again", async () => {
    const { current, settle } = await use(useUpdateAssistant);
    refusal = new ApiError("precondition_failed", "stale", 412);
    current().mutate({ memory_enabled: false });
    await settle();
    expect(reads).toBe(2);
  });
});

describe("its memory", () => {
  it("loses one entry, or all of them, and is read again", async () => {
    const one = await use(useDeleteAssistantMemory);
    one.queryClient.setQueryData(assistantMemoriesKey("org_1"), []);
    one.current().mutate(7);
    await one.settle();
    expect(one.queryClient.getQueryState(assistantMemoriesKey("org_1"))?.isInvalidated).toBe(true);
    unmount();
    const all = await use(useClearAssistantMemories);
    all.current().mutate();
    await all.settle();
    expect(sent.map(([method, path, init]) => [method, path, init.params])).toEqual([
      ["DELETE", `${ASSISTANT}/memories/{id}`, { path: { orgId: "org_1", id: 7 } }],
      ["DELETE", `${ASSISTANT}/memories`, { path: { orgId: "org_1" } }],
    ] as never);
  });

  it("counts an entry already gone as deleted, any other refusal as a failure", async () => {
    const { current, settle } = await use(useDeleteAssistantMemory);
    refusal = new ApiError("not_found", "gone", 404);
    current().mutate(7);
    await settle();
    expect(current().isSuccess).toBe(true);
    refusal = new ApiError("internal_error", "boom", 500);
    current().mutate(7);
    await settle();
    expect(current().isError).toBe(true);
  });
});

describe("a proposal accepted", () => {
  it("has the verdict on its integrations read again", async () => {
    const { current, settle, queryClient } = await use(() => useAnswerProposal("prop_1"));
    const verdict = ["get", "/api/agents/{scope}/{name}/connection-readiness", {}];
    queryClient.setQueryData(verdict, {});
    spyOn(client, "POST").mockResolvedValue(answer({ status: "applied" }));
    current().mutate("accept");
    await settle();
    expect(queryClient.getQueryState(verdict)!.isInvalidated).toBe(true);
  });
});

describe("the deletion of the assistant", () => {
  const mine = { id: "@acme/mine", spaceId: "spc_me" };

  it("leads back to the chat, which reads it again and creates none", async () => {
    const { current, settle, address, queryClient } = await use(useDeleteAssistant);
    queryClient.setQueryData(assistantMemoriesKey("org_1"), []);
    exists = false;
    current().mutate(mine);
    await settle();
    expect(sent.map(([method]) => method)).toEqual(["DELETE"]);
    expect(address()).toBe("/o/acme/s/all/chat");
    expect(queryClient.getQueryData(assistantMemoriesKey("org_1"))).toBeUndefined();
    // Left as it was for My assistant, which is still mounted.
    expect(queryClient.getQueryState(assistantKey("org_1"))).toMatchObject({
      isInvalidated: true,
      data: mine,
    });
    expect(said).not.toHaveBeenCalled();
  });

  it("is refused while it answers, and says what to wait for", async () => {
    const { current, settle, address } = await use(useDeleteAssistant);
    refusal = new ApiError("agent_in_use", "busy", 409);
    current().mutate(mine);
    await settle();
    expect(said.mock.calls[0]![0]).toContain("Votre assistant travaille encore");
    expect(address()).toBe("/o/acme/s/all/assistant");
  });
});
