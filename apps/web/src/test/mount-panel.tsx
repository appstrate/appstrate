// SPDX-License-Identifier: Apache-2.0

/** What a side panel holds, mounted for real and settled: the page on top alone, as its reader sees it. */

import { act, type ReactNode } from "react";
import { elementsOf, propsOf } from "../../../../packages/ui/test/plain-document.ts";
import { mountNode, nameOf } from "./mount-node.tsx";
import { inPanel } from "./panel-frame.tsx";

export async function mountPanel(at: HTMLElement, node: ReactNode, spaces: readonly unknown[]) {
  const mounted = await mountNode(at, inPanel(node), spaces);
  const { queryClient } = mounted;
  const settled = async () => {
    for (let turn = 0, idle = 0; idle < 5 && turn < 500; turn += 1) {
      await act(() => Bun.sleep(1));
      idle = queryClient.isFetching() ? 0 : idle + 1;
    }
  };
  await settled();
  /** What is under the page on top stays drawn, hidden. */
  const top = () => {
    const layers = mounted
      .elements()
      .find(({ attributes }) => attributes.get("class")?.startsWith("isolate flex"));
    return (layers?.lastChild ?? at) as HTMLElement;
  };
  const elements = () => elementsOf(top());
  const buttons = () => elements().filter(({ tagName }) => tagName === "BUTTON");
  const pressed = async (tagName: string, label: string) => {
    const target = elements().find(
      (each) => each.tagName === tagName && nameOf(each).startsWith(label),
    )!;
    const nativeEvent = { preventDefault() {}, stopPropagation() {} };
    const event = { ...nativeEvent, nativeEvent, currentTarget: target, button: 0 };
    await act(async () => propsOf(target).onClick(event));
    await settled();
  };
  return {
    ...mounted,
    settled,
    elements,
    buttons,
    names: () => buttons().map(nameOf),
    text: () => top().textContent ?? "",
    /** Types in the search field, and lets it pause. */
    search: async (value: string) => {
      const field = elements().find(({ tagName }) => tagName === "INPUT");
      await mounted.type(value, field);
      await act(() => Bun.sleep(320));
      await settled();
    },
    /** Presses the first button whose name starts with `label`. */
    press: (label: string) => pressed("BUTTON", label),
    /** Follows the first link whose name starts with `label`. */
    follow: (label: string) => pressed("A", label),
  };
}
