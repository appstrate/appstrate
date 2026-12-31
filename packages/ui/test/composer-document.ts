// SPDX-License-Identifier: Apache-2.0

/** What a message box asks of the plain document besides: its field found and focused, a file picker. */

import { afterEach, beforeAll } from "bun:test";
import { act } from "react";
import { elementsOf, propsOf, type Drawn } from "./plain-document.ts";

/** To call once per file, after `installPlainDocument`. */
export function installComposerDocument() {
  let focused: Drawn[] = [];
  let picker: (Drawn & Partial<HTMLInputElement>) | undefined;
  beforeAll(() => {
    const create = document.createElement;
    document.createElement = (tag: string) => {
      const node = create(tag) as Drawn;
      const is = (each: string, at: Drawn) =>
        each === at.tagName.toLowerCase() ||
        [...at.attributes.keys()].some((name) => `[${name.toLowerCase()}]` === each);
      return Object.assign(node, {
        focus: () => void focused.push(node),
        click: () => void (picker = node),
        remove: () => void node.parentNode?.removeChild(node),
        querySelector: (selector: string) =>
          elementsOf(node).find((at) => selector.split(", ").some((each) => is(each, at))) ?? null,
      });
    };
  });
  afterEach(() => {
    focused = [];
    picker = undefined;
  });
  return {
    /** What was given the focus since the last time. */
    focused: () => focused.splice(0),
    /** The file picker that is open. */
    picker: () => picker,
    /** Answers it. */
    choose: (...files: File[]) =>
      act(async () => {
        const input = picker!;
        picker = undefined;
        Object.assign(input, { files }).onchange!(new Event("change"));
      }),
  };
}

/** What a browser does with an event: from its element up, until a handler stops it. */
export async function fire(node: Drawn, handler: string, native: object = {}) {
  let prevented = false;
  let stopped = false;
  await act(async () => {
    for (let at: Drawn | null = node; at && !stopped; at = at.parentNode as Drawn | null) {
      const props = propsOf(at) as Record<string, ((event: object) => void) | undefined>;
      props?.[handler]?.({
        button: 0,
        detail: 1,
        ...native,
        nativeEvent: native,
        target: node,
        currentTarget: at,
        preventDefault: () => (prevented = true),
        stopPropagation: () => (stopped = true),
      });
    }
  });
  return { prevented, stopped };
}

/** Files dropped on `node`; `effect`: what the pointer says of it. */
export async function dropOn(node: Drawn, ...files: File[]) {
  const dataTransfer = { types: ["Files"], files, dropEffect: "copy" };
  await fire(node, "onDragOver", { dataTransfer });
  const { prevented } = await fire(node, "onDrop", { dataTransfer });
  return { prevented, effect: dataTransfer.dropEffect };
}
