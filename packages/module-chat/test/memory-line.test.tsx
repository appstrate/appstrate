// SPDX-License-Identifier: Apache-2.0

/** What the thread keeps in view of a memory the assistant wrote, and of a change it proposed. */

import { afterEach, describe, expect, it } from "bun:test";
import { ThreadPrimitive } from "@assistant-ui/react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { platformToolName } from "@appstrate/core/integration";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import { installPlainDocument } from "../../ui/test/plain-document.ts";
import { CallBreakout } from "../src/ui/call-breakouts.tsx";
import { memoryWriteOf } from "../src/ui/memory-write.ts";
import { ChatHostProvider, type ChatHost } from "../src/ui/runtime-context.ts";
import { testHost } from "./test-host.ts";
import { assistantEntry, threadOf, ThreadRuntime, userEntry } from "./thread-fixture.tsx";

const container = installPlainDocument();
let unmount = () => {};
afterEach(() => {
  unmount();
  unmount = () => {};
});

function call(name: string, args: unknown, memory?: unknown): ToolCallItem {
  const response = { content: [{ type: "text", text: "Saved." }], memory };
  return {
    id: "c_1",
    name,
    arguments: args,
    response: { type: "tool_call_response", id: "c_1", response, is_error: false },
    state: "success",
  } as ToolCallItem;
}
const written = (id: number, extra: object = {}) => ({
  id,
  key: null,
  action: "written",
  ...extra,
});

describe("memoryWriteOf", () => {
  it("reads the write from the response and its text from the call", () => {
    expect(memoryWriteOf(call("note", { content: "Aime le thé" }, written(1)))).toEqual({
      id: 1,
      key: null,
      action: "written",
      text: "Aime le thé",
    });
    expect(
      memoryWriteOf(
        call("pin", { key: "ville", content: { nom: "Lyon" } }, written(2, { key: "ville" })),
      ),
    ).toMatchObject({ key: "ville", text: '{"nom":"Lyon"}' });
  });

  it("gives a deletion no text, and a response that names no memory nothing", () => {
    const deleted = written(3, { action: "deleted" });
    expect(memoryWriteOf(call("edit_note", { id: 3, delete: true }, deleted))?.text).toBeNull();
    for (const memory of [
      undefined,
      {},
      { id: "3", action: "written" },
      written(3, { action: "?" }),
    ]) {
      expect(memoryWriteOf(call("note", { content: "x" }, memory))).toBeNull();
    }
  });
});

type Drawn = HTMLElement & Record<string, unknown> & { attributes: ReadonlyMap<string, string> };
const elementsOf = (at: HTMLElement): Drawn[] =>
  [...(at.childNodes as unknown as Drawn[])].flatMap((node) =>
    node.nodeType === 1 ? [node, ...elementsOf(node)] : [],
  );

/** Mounts `item` in the first of two replies when `last` is false, in the only one otherwise. */
function mount(item: ToolCallItem, over: Partial<ChatHost> = {}, last = true, times = 1) {
  const at = container();
  const root = createRoot(at);
  const later = [userEntry("e_u", "Merci"), assistantEntry("e_b", "De rien.")];
  const messages = threadOf([assistantEntry("e_a", "Noté."), ...(last ? [] : later)]);
  const Reply = () => Array.from({ length: times }, (_, i) => <CallBreakout key={i} item={item} />);
  act(() =>
    root.render(
      <ChatHostProvider value={testHost({ t: (key) => key, ...over })}>
        <ThreadRuntime messages={messages}>
          <ThreadPrimitive.MessageByIndex index={0} components={{ Message: Reply }} />
        </ThreadRuntime>
      </ChatHostProvider>,
    ),
  );
  unmount = () => act(() => root.unmount());
  const byTestId = (id: string) =>
    elementsOf(at).find((node) => node.attributes.get("data-testid") === id);
  return {
    text: () => at.textContent ?? "",
    button: () => byTestId("memory-delete"),
    buttons: () => elementsOf(at).filter(({ tagName }) => tagName === "BUTTON").length,
    status: () => elementsOf(at).find((node) => node.attributes.get("tabindex") === "-1")!,
    press: () => {
      const button = byTestId("memory-delete")!;
      const key = Object.keys(button).find((name) => name.startsWith("__reactProps$"))!;
      return act(async () => (button[key] as { onClick: () => void }).onClick());
    },
  };
}

describe("a memory in the thread", () => {
  it("says in one line what was written, by the tool's name in the chat or in a run", () => {
    for (const name of ["note", platformToolName("note")]) {
      const drawn = mount(call(name, { content: "Aime\nle thé" }, written(10)));
      expect(drawn.text()).toBe("memory.written · Aime le thémemory.delete");
      expect(drawn.status().attributes.get("title")).toBe("Aime le thé");
      unmount();
    }
    unmount = () => {};
  });

  it("titles the preferences by their name, any other key as it is", () => {
    const pin = (key: string) =>
      mount(call("pin", { key, content: "Court" }, written(20, { key }))).text();
    expect(pin("preferences")).toBe("memory.written · memory.preferences · Courtmemory.delete");
    unmount();
    expect(pin("ville")).toBe("memory.written · ville · Courtmemory.delete");
  });

  it("offers no deletion of an older reply's memory, nor of a deleted one", () => {
    const older = mount(
      call("pin", { key: "ville", content: "Lyon" }, written(11, { key: "ville" })),
      {},
      false,
    );
    expect(older.text()).toBe("memory.written · ville · Lyon");
    unmount();
    const deleted = mount(
      call("edit_note", { id: 12, delete: true }, written(12, { action: "deleted" })),
    );
    expect(deleted.text()).toBe("memory.deleted");
  });

  it("draws nothing for a call that wrote none", () => {
    expect(mount({ ...call("note", {}), state: "error" }).text()).toBe("");
  });

  it("deletes, says so where it stood, and keeps the focus there", async () => {
    const deleted: number[] = [];
    const item = call("note", { content: "Aime le thé" }, written(13));
    const deleteMemory = async (id: number) => void deleted.push(id);
    const drawn = mount(item, { deleteMemory });
    let focused = false;
    Object.assign(drawn.status(), { focus: () => (focused = true) });
    await drawn.press();
    expect(deleted).toEqual([13]);
    expect(drawn.text()).toBe("memory.deleted · Aime le thé");
    // The focus reads it: a live region would say it a second time.
    expect(focused).toBe(true);
    expect(drawn.status().attributes.has("aria-live")).toBe(false);
    unmount();
    // Drawn again: still deleted.
    expect(mount(item, { deleteMemory }).text()).toBe("memory.deleted · Aime le thé");
  });

  it("is deleted on every line about it at once", async () => {
    const deleteMemory = async () => {};
    const item = call("note", { content: "Aime le thé" }, written(15));
    const drawn = mount(item, { deleteMemory }, true, 2);
    expect(drawn.buttons()).toBe(2);
    await drawn.press();
    expect(drawn.buttons()).toBe(0);
    expect(drawn.text()).toBe("memory.deleted · Aime le thé".repeat(2));
  });

  it("keeps the memory and its button when the deletion fails", async () => {
    const drawn = mount(call("note", { content: "Aime le thé" }, written(14)), {
      deleteMemory: () => Promise.reject(new Error("offline")),
    });
    await drawn.press();
    expect(drawn.text()).toBe("memory.written · Aime le thémemory.delete");
    expect(drawn.button()!.attributes.get("aria-disabled")).toBe("false");
  });
});

describe("a proposed change in the thread", () => {
  const ProposalCard = ({ proposalId }: { proposalId: string }) => <p>card {proposalId}</p>;
  const answered = (text: string) =>
    ({
      ...call("propose_settings", { reason: "never read" }),
      response: {
        type: "tool_call_response",
        id: "c_1",
        response: { content: [{ type: "text", text }] },
        is_error: false,
      },
    }) as ToolCallItem;

  it("is the host's card of the proposal the result names", () => {
    const text = JSON.stringify({ proposal_id: "prp_1", status: "open", note: "…" });
    expect(mount(answered(text), { ProposalCard }).text()).toBe("card prp_1");
  });

  it("is nothing without one", () => {
    expect(mount(answered('{"code":"invalid"}'), { ProposalCard }).text()).toBe("");
  });
});
