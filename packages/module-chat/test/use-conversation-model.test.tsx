// SPDX-License-Identifier: Apache-2.0

/**
 * `useConversationModel` mounted for real over a `QueryClient` and a fake server: a pick is the
 * conversation's own, written on its row, or carried by its first message before it has one.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ModelChoice } from "../src/ui/model-choice.ts";
import type { OrgModelOption } from "../src/ui/models-data.ts";
import { setSessionAwaitingCreation } from "../src/ui/session-creation.ts";
import { useConversationModel, type ConversationModel } from "../src/ui/use-conversation-model.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";
import { installPlainDocument } from "../../ui/test/plain-document.ts";

const container = installPlainDocument();

const MODELS: OrgModelOption[] = ["org", "mine", "other"].map((id) => ({
  id,
  modelId: id,
  apiShape: null,
  label: id,
  is_default: id === "org",
}));

const settle = () => act(async () => void (await Bun.sleep(5)));

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  setSessionAwaitingCreation("chs_1", false);
});

async function mount(
  initial: ModelChoice | undefined,
  answer: () => Response | Promise<Response> = () => Response.json({}),
) {
  const request = requestAnswering(answer);
  const transport = transportOver(request);
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const result = {} as { current: ConversationModel };
  let props = { id: "chs_1", stored: initial, models: MODELS };
  function Probe() {
    result.current = useConversationModel({ transport, ...props, assistant: null });
    return null;
  }
  root = createRoot(container());
  const render = async (next: Partial<typeof props> = {}) => {
    props = { ...props, ...next };
    await act(async () =>
      root!.render(
        <QueryClientProvider client={client}>
          <Probe />
        </QueryClientProvider>,
      ),
    );
  };
  await render();
  return {
    render,
    current: () => result.current,
    shown: () => result.current.selected.id,
    turn: (creating = false) => result.current.choiceForTurn(creating),
    pick: (id: string) => act(async () => result.current.pick(id)),
    patches: () =>
      request.calls.map(({ path, init }) => ({ path, body: JSON.parse(String(init?.body)) })),
  };
}

const row = (model_id: string | null = null): ModelChoice => ({ model_id, generation: null });

describe("a conversation the server holds", () => {
  it("writes a pick on its row, and says nothing of it with the next message", async () => {
    const page = await mount(row());
    expect(page.shown()).toBe("org");
    await page.pick("mine");
    await settle();
    expect(page.patches()).toEqual([
      { path: "/api/orgs/org_1/chat/sessions/chs_1", body: { model_id: "mine" } },
    ]);
    await page.render({ stored: row("mine") });
    expect(page.shown()).toBe("mine");
    expect(page.turn()).toEqual({});
  });

  it("says a pick still on its way with the message, which may arrive first", async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const page = await mount(row(), () => answered.then(() => Response.json({})));
    await page.pick("mine");
    await settle();
    expect(page.turn()).toEqual({ model_id: "mine" });
    answer();
    await settle();
    expect(page.turn()).toEqual({});
  });

  it("goes back to the stored model when the pick is refused", async () => {
    const page = await mount(row("mine"), () => new Response(null, { status: 400 }));
    await page.pick("other");
    await settle();
    expect(page.shown()).toBe("mine");
  });

  it("keeps `pick` when the row changes and its model does not", async () => {
    const page = await mount(row("mine"));
    const { pick } = page.current();
    await page.render({ stored: row("mine") });
    expect(page.current().pick).toBe(pick);
  });

  it("sends a message to the model shown when the chosen one is served no more", async () => {
    const page = await mount(row("gone"));
    expect(page.shown()).toBe("org");
    expect(page.turn()).toEqual({ model_id: "org" });
  });
});

describe("a conversation not created yet", () => {
  it("keeps the pick for its first message, and asks the server nothing", async () => {
    const page = await mount(undefined);
    await page.pick("mine");
    expect(page.shown()).toBe("mine");
    expect(page.turn()).toEqual(row("mine"));
    expect(page.patches()).toEqual([]);
  });

  it("says the pick with the message that creates it, a row shown ahead of the server or not", async () => {
    const page = await mount(undefined);
    await page.pick("mine");
    await page.render({ stored: row("mine") });
    expect(page.turn(true)).toEqual(row("mine"));
    expect(page.turn()).toEqual({});
  });

  it("keeps the pick when that message was refused for now, its row made without it", async () => {
    const page = await mount(undefined);
    await page.pick("mine");
    await page.render({ stored: row() });
    expect(page.shown()).toBe("mine");
    expect(page.turn(true)).toEqual(row("mine"));
  });

  describe("whose first message was refused, the model it named served no more", () => {
    const refused = async () => {
      const page = await mount(undefined);
      await page.pick("mine");
      await act(async () => page.current().setGeneration({ temperature: 0.2 }));
      await page.render({ stored: row(), models: MODELS.filter(({ id }) => id !== "mine") });
      return page;
    };

    it("names the model shown, without the settings of the other", async () => {
      const page = await refused();
      expect(page.shown()).toBe("org");
      expect(page.turn(true)).toEqual({ model_id: "org" });
    });

    it("says what was chosen since: another model, or settings for the one shown", async () => {
      const page = await refused();
      for (const since of [row("other"), { ...row(), generation: { temperature: 0.7 } }]) {
        await page.render({ stored: since });
        expect(page.turn(true)).toEqual(since);
      }
    });
  });

  it("gives its pick to no other conversation", async () => {
    const page = await mount(undefined);
    await page.pick("mine");
    await page.render({ id: "chs_2" });
    expect(page.shown()).toBe("org");
    expect(page.turn()).toEqual(row());
  });

  it("writes a pick made while its first message is on its way once the server holds it", async () => {
    const page = await mount(undefined);
    setSessionAwaitingCreation("chs_1", true);
    await page.render({ stored: row() });
    await page.pick("mine");
    await settle();
    expect(page.shown()).toBe("mine");
    expect(page.patches()).toEqual([]);
    setSessionAwaitingCreation("chs_1", false);
    await settle();
    expect(page.patches()).toHaveLength(1);
  });

  it("keeps the pick when that message was refused and created nothing", async () => {
    const page = await mount(undefined, () => new Response(null, { status: 404 }));
    await page.render({ stored: row() });
    await page.pick("mine");
    await settle();
    await page.render({ stored: undefined });
    expect(page.shown()).toBe("mine");
    expect(page.turn()).toEqual(row("mine"));
  });
});
